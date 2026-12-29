---
photos:
    - "/images/og/postgresql-18-async-io-skip-scan-deep-dive.png"
title: PostgreSQL 18 深度解析：非同步 I/O（AIO）與 B-tree Skip Scan 如何改變讀取路徑
date: 2026-12-21 09:16:00
updated: 2026-12-29 09:16:00
tags: [PostgreSQL, Performance-Tuning, B-tree, EXPLAIN]
categories: [PostgreSQL, Performance-Tuning]
keywords: PostgreSQL 18,async IO,AIO,io_method,io_workers,io_uring,effective_io_concurrency,pg_aios,skip scan,B-tree,Index Searches,multicolumn index
description: "PostgreSQL 18 AIO 與 B-tree skip scan 深度解析：io_method 三模式、effective_io_concurrency 預設 16、pg_aios 觀測，及缺前導欄時 skip scan 的成本與邊界，附可重現 SQL。"
lang: zh-tw
hreflang:
    zh-TW: /postgresql-18-async-io-skip-scan-deep-dive/
    en: /postgresql-18-async-io-skip-scan-deep-dive-en/
---

## 前言：升級到 18，計畫沒變、速度變了，先別急著歸功

PostgreSQL 18（2025-09-25 發布）有兩個不寫在 SQL 裡、卻直接改變讀取路徑的機制：**非同步 I/O 子系統**（AIO）與 **B-tree skip scan**。前者改變「backend 怎麼等磁碟」，後者改變「複合索引缺前導欄條件時還能不能用」。兩者共同的陷阱是：它們預設就開著（或由 planner 自動選），所以升級後變快或變慢，你在 `EXPLAIN` 裡不一定看得出原因——除非你知道要看哪一行、查哪個 view。

這篇把兩個機制拆到參數與執行層級：AIO 的三種 `io_method` 差在哪、`effective_io_concurrency` 預設從 1 變 16 的意義、哪些操作吃得到 AIO、哪些吃不到；skip scan 在 nbtree 裡實際做了什麼改寫、什麼基數下 planner 才會選、`Index Searches` 怎麼讀。效能排查的整體方法見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)，AIO 要讀的那一頁不在快取時由誰決定逐出，見 [PostgreSQL Shared Buffers 深度解析：Clock Sweep 如何決定哪一頁被踢出快取？](/postgresql-shared-buffers-clock-sweep-deep-dive/)，索引基礎見 [資料庫索引深入](/dbindex-1/) 與 [Join 與索引改善](/join-index-improve/)，成本參數的背景見 [postgresql 執行計畫重要因子 (成本因子調教)](/postgresql-cost-factor-tuning/)；更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)。

先講結論，後面再證明：

- AIO 在 18 只加速**讀取**路徑：sequential scan、bitmap heap scan、vacuum（含 ANALYZE 的 block sampling）。寫入、checkpoint、WAL 不在範圍內。
- `io_method` 預設 `worker`（3 個 I/O worker process），只能在 server 啟動時設定，reload 改不了；`io_uring` 需要以 liburing 編譯的 build，不是改個參數就有。
- Skip scan 不是「前導欄不重要了」：它等於對前導欄每個 distinct 值各做一次 index search。前導欄基數低時大勝，基數高時 planner 會自己放棄——欄位順序的設計原則沒有被廢除，只是多了一個緩衝。

## 一、AIO 解決的問題：backend 一次只能等一個 read

在 18 之前，PostgreSQL 的讀取模型本質上是同步的：backend 需要一個不在 shared_buffers 的 page，就發出 read、等它完成、處理、再要下一頁。`effective_io_concurrency` 與 `posix_fadvise` 的 prefetch 是舊時代的緩解手段——先告訴 OS「等一下會讀這些」，但 backend 本身仍然逐頁等待，儲存裝置的並行能力（尤其 NVMe 的 queue depth）用不滿。掃描越長、cache miss 越多，這個「一問一答」的延遲就越直接變成查詢時間。

18 的 AIO 子系統把模型改成：backend 把多個 read request **排入佇列**，繼續執行，等真正需要資料時再收割完成結果。官方發布說明對它的定位很明確：讓多個 I/O request 並行發出，sequential scan、bitmap heap scan、vacuum 這類「要讀很多頁」的路徑受益。這也是為什麼它對點查（primary key lookup，一次一頁）幾乎無感——那裡沒有「很多頁可以排隊」。

## 二、三種 io_method：同一個佇列，三種執行者

佇列怎麼被執行，由 `io_method` 決定，三個值在官方文件（[Resource Consumption](https://www.postgresql.org/docs/18/runtime-config-resource.html#GUC-IO-METHOD)）定義得很乾淨：

| `io_method` | 執行方式 | 前提 | 取捨 |
|---|---|---|---|
| `worker`（預設） | backend 把 request 放進 shared memory，由專職 I/O worker process 代為讀取 | 無特殊前提，跨平台 | 多一跳 process 間交接；worker 數（`io_workers`，預設 3）是全域共用池 |
| `io_uring` | backend 直接透過 Linux io_uring 的 submission/completion ring 送出與收割 | Linux，且 PostgreSQL 以 `--with-liburing`（Meson 為 `-Dliburing`）編譯；kernel 與容器 runtime 需允許 io_uring syscall | 少一跳，但部署條件最嚴；容器預設 seccomp profile 可能直接擋下 |
| `sync` | AIO-eligible 的 I/O 改以同步方式執行 | 無 | 等於回到 17 的行為；用途是對照組與事故排除，不是效能選項 |

三個實務上最容易踩的點：

1. **`io_method` 只能在 server 啟動時設定。** 改 `postgresql.conf` 後 reload 不會生效，`SHOW io_method` 還是舊值——排查「我明明改了為什麼沒變」時先查這個。
2. **`io_uring` 是編譯期選項。** 先用 `pg_config --configure` 確認 build 有沒有 liburing，再談 kernel 版本；託管服務（RDS、Cloud SQL 等）由供應商決定，你通常改不了。
3. **`io_workers` 只在 `worker` 模式有意義**，而且是全 instance 共用的池：很多 backend 同時做大掃描時，3 個 worker 可能成為排隊點。調高之前先用下面的觀測方法確認它真的是瓶頸。版本注意：PostgreSQL 19 起 `io_workers` 被 `io_min_workers`/`io_max_workers` 的自動調整取代，跨版本抄設定檔時要留意。

## 三、effective_io_concurrency 預設 1 → 16：這才是多數人實際感受到的變化

AIO 上線的同時，`effective_io_concurrency` 的預設值從 1 提高到 16（範圍 1–1000，設 0 表示不發出非同步 request），`maintenance_io_concurrency` 同樣預設 16。這個參數決定單一 session 嘗試同時保持多少個 I/O 在飛——也就是佇列的寬度。

這裡有個判讀上的陷阱：**升級後掃描變快，可能只是預設值變了，不代表你的儲存需要 16。** 反過來，在慢速或高延遲儲存（網路磁碟、忙碌的雲端 volume）上，16 個並行 read 也可能把延遲放大成排隊。正確做法是把它當實驗變數：在同一份資料、同一條查詢上比較 1 / 16 / 32，冷熱 cache 分開量，並記錄 `EXPLAIN (ANALYZE, BUFFERS)` 的 read 數量確認讀的是同一批頁。量測數字待實測回填（TBD），本文不編造 benchmark；可跑的腳本在第六節。

另一個邊界：AIO 只處理**讀**。checkpoint 寫出、background writer、WAL fsync 都不是 AIO 路徑。如果你的瓶頸是寫入延遲或 checkpoint 抖動，調 `io_method` 不會救你，要回到 [Postgresql AutoVacuum 介紹](/postgresql-autovacuum/) 與 checkpoint 參數那條線。

## 四、怎麼觀測：pg_aios 與 pg_stat_io

18 新增 `pg_aios` view，顯示目前正在進行的非同步 I/O handle。掃描跑到一半時另開 session 查它，可以直接回答「AIO 到底有沒有在動」：

```sql
-- 先確認自己跑的是什麼
SHOW server_version;
SHOW io_method;
SELECT name, setting, unit, context
FROM pg_settings
WHERE name IN ('io_method', 'io_workers',
               'effective_io_concurrency', 'maintenance_io_concurrency');

-- 掃描進行中，另一個 session 觀察在飛的 AIO
SELECT pid, io_worker_pid, operation, off, length, target
FROM pg_aios;
```

判讀方式：`io_method = worker` 時應該看到 `io_worker_pid` 有值；完全查不到列，可能是掃描太小（全在 cache）、`effective_io_concurrency = 0`，或你查的時機掃描已結束。長期趨勢則看 `pg_stat_io`，依 backend type 與 context 分開讀寫計數，避免把 autovacuum 的讀算到查詢頭上。

## 五、Skip scan：把「缺前導欄」改寫成一串等值搜尋

傳統規則你一定背過：複合 B-tree `(a, b)`，查詢只給 `WHERE b = ?` 時索引幫不上忙，因為 B-tree 先依 `a` 排序，`b` 的值散落在每個 `a` 區段裡。官方文件的精確表述是：前導欄的等值條件（加上第一個非等值欄的不等式）限定掃描範圍，右邊欄位的條件只能在索引內過濾、省下 heap 存取，不保證縮小掃描範圍。

18 的 skip scan 沒有推翻這條規則，它在 nbtree 內部做了一個改寫：把 `WHERE b = 5` 展開成概念上的

```sql
WHERE a = ANY (<索引中每個可能的 a 值>) AND b = 5
```

這些 `a` 值不是先全部物化成陣列，而是掃描推進時**按需產生**（skip array）：對每個 distinct 的 `a`，直接 descend 到 `(a, b = 5)` 的位置讀取命中的 leaf entries，再跳到下一個 `a`，中間整段 leaf pages 直接跳過。所以成本模型很直白：**大約每個 distinct 前導值一次 index search**。`a` 是 status 這種個位數基數時，這是幾次搜尋換掉一次全表掃描；`a` 是 tenant_id 且有上萬個 distinct 值時，這是上萬次搜尋，planner 成本估算會自己選 seq scan——官方文件也明講，只在前導欄 distinct 值少到「預期能跳過大部分索引」時才會採用。

驗證與判讀靠 18 新增的 `Index Searches`（`EXPLAIN ANALYZE` 在 index scan node 下報告搜尋次數）：

```sql
-- 可重現範例：低基數前導欄
CREATE TABLE orders_demo (
    id          bigint GENERATED ALWAYS AS IDENTITY,
    status      text NOT NULL,
    customer_id bigint NOT NULL,
    payload     text
);
INSERT INTO orders_demo (status, customer_id, payload)
SELECT (ARRAY['new','paid','shipped','done','cancelled'])[1 + (g % 5)],
       (g * 7919) % 50000,
       repeat('x', 100)
FROM generate_series(1, 500000) AS g;
CREATE INDEX orders_demo_status_customer_idx
    ON orders_demo (status, customer_id);
ANALYZE orders_demo;

-- 只給第二欄：18 應出現 Index Scan 且 Index Searches 約等於 status 的 distinct 數
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, status FROM orders_demo WHERE customer_id = 4242;
```

判讀三件事：有沒有走 index scan、`Index Searches` 是不是接近 distinct 數（多出來的通常是邊界搜尋）、buffers 讀取量跟 seq scan 方案差多少。若 planner 仍選 seq scan，先查前導欄實際基數（`SELECT count(DISTINCT status) FROM orders_demo;`）與統計是否新鮮，不要先懷疑功能沒開——skip scan 沒有開關，它是 planner 成本選擇的一部分。

取捨面要講清楚：skip scan 讓「為了第二欄多建一個索引」在低基數前導欄情境下可能變成冗餘，但**不要因此就刪索引或亂排欄位順序**。高頻查詢的欄位仍應放前導；skip scan 是緩衝，不是設計原則的替代品。刪索引前用真實資料分佈跑上面的驗證，並觀察一段時間的 `pg_stat_user_indexes`。

## 六、可重現驗證腳本（數字待實測回填）

```sql
-- AIO 對照：同一條掃描在不同佇列寬度下的表現
-- 注意：io_method 需重啟才能改，這裡只調 session 層的 effective_io_concurrency
SET effective_io_concurrency = 1;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM orders_demo WHERE payload LIKE '%x%';
SET effective_io_concurrency = 16;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM orders_demo WHERE payload LIKE '%x%';
SET effective_io_concurrency = 0;  -- 關閉非同步 request 作為對照組
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM orders_demo WHERE payload LIKE '%x%';
```

實測時固定三件事：資料量（表要大到超出 cache，否則量到的是記憶體）、cache 狀態（每組之間是否重啟或用不同資料）、並行度（單 session 與多 session 結果會不同，`io_workers` 是共用池）。本文的效能數字欄位留 TBD，等在目標環境實測後回填，不引用他人的 benchmark 當自己的結論。

## 七、實務檢查清單

- [ ] `SHOW io_method` 確認實際生效值；改過設定檔但沒重啟等於沒改。
- [ ] 想用 `io_uring` 前，先 `pg_config --configure` 確認 liburing 編譯支援，再確認容器 seccomp 與 kernel 允許。
- [ ] 升級後掃描速度變化，先分清是 AIO 本身還是 `effective_io_concurrency` 預設 1→16 的效果，用 0/1/16 對照組驗證。
- [ ] 瓶頸在寫入、checkpoint、WAL 時不要調 AIO——那不是它的路徑。
- [ ] 大掃描期間查 `pg_aios` 確認 AIO 有在飛；長期趨勢看 `pg_stat_io` 並分 backend type。
- [ ] 複合索引缺前導欄查詢，用 `EXPLAIN (ANALYZE, BUFFERS)` 看 `Index Searches` 是否接近前導欄 distinct 數。
- [ ] 前導欄基數高時不要期待 skip scan；高頻查詢欄位仍放前導，刪「冗餘」索引前先用真實分佈驗證。
- [ ] 跨 18/19 抄設定時注意 `io_workers` 在 19 被 `io_min_workers`/`io_max_workers` 取代。

skip scan 是否划算取決於前導欄 distinct 數的估計準不準，統計資訊的機制見 [Planner 統計資訊深度解析](/postgresql-planner-statistics-analyze-mcv-histogram-deep-dive/)。

## 參考資料

- [PostgreSQL 18 Release Notes](https://www.postgresql.org/docs/18/release-18.html)
- [Resource Consumption（io_method / io_workers / effective_io_concurrency）](https://www.postgresql.org/docs/18/runtime-config-resource.html#GUC-IO-METHOD)
- [Multicolumn Indexes（skip scan 說明）](https://www.postgresql.org/docs/18/indexes-multicolumn.html)
