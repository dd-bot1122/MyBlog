---
title: pgvector 向量為什麼慢？HNSW 之外，先看 TOAST、halfvec 與 STORAGE PLAIN
date: 2026-12-20 09:16:00
tags: [PostgreSQL, pgvector, TOAST, HNSW, halfvec, Performance-Tuning]
categories: [PostgreSQL, Performance-Tuning]
keywords: pgvector,PostgreSQL,TOAST,halfvec,HNSW,STORAGE PLAIN,detoast,iterative index scan,vector storage,embedding
description: "1536 維 vector 佔 6152 bytes，早就超過 TOAST 閾值。本文從儲存大小、detoast、planner 成本估算一路拆到 halfvec 與 STORAGE PLAIN 的取捨，附可重現 SQL 與 recall 驗證方法；效能數字待實測回填，不編造 benchmark。"
lang: zh-tw
hreflang:
    zh-TW: /pgvector-toast-halfvec-hnsw/
    en: /pgvector-toast-halfvec-hnsw-en/
updated: 2026-12-23 14:10:00
photos:
    - "/images/og/pgvector-toast-halfvec-hnsw.png"
---

## 前言：索引建了，還是慢

pgvector 上線後最常見的排查路徑是：建 HNSW、調 `hnsw.ef_search`、再調 `m` 與 `ef_construction`。這些都重要，但它們只處理「圖怎麼走」。如果你的 embedding 是 768、1024、1536 維，另一個成本在圖之外，而且常常先發生：**向量根本不在主表那一頁裡，它在 TOAST 表裡**。

這篇從儲存層切入：先算大小，再看 TOAST 如何改變 I/O 與 planner 的判斷，最後比較 `vector`、`halfvec`、`STORAGE PLAIN` 三種組合的代價。TOAST 本身的機制（varlena header、切塊、detoast 流程）我在 [深入 PostgreSQL 變長度資料儲存：Varlena 與 TOAST 機制完整解析](/postgresql-varlena-toast-deep-dive/) 拆過，這裡只談它撞上向量時的後果。效能排查的整體方法見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)，頁面佈局見 [postgresql Page 深入淺出](/postgresql-page-deepknow/)；更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)。

先講結論，後面再證明：

- 1536 維 `vector` 是 6152 bytes，遠超約 2 KB 的 TOAST 閾值，預設幾乎必然 out-of-line。
- pgvector 官方效能建議只有兩句：用 `halfvec` 縮小 working set、用 `PLAIN` storage。兩句背後都是儲存層，不是索引層。
- `PLAIN` 不是免費的：它把大欄位塞回 heap page，換來的是其他欄位掃描、更新與 vacuum 的代價。要不要用，取決於你的查詢形狀。

## 一、先算大小：向量是「大欄位」，不是一般欄位

依 pgvector 官方文件（[pgvector/pgvector](https://github.com/pgvector/pgvector)）：

- `vector`：`4 * dimensions + 8` bytes（每維一個 float32）
- `halfvec`：`2 * dimensions + 8` bytes（每維一個 float16）

| 維度 | `vector` | `halfvec` | 相對 8 KB page |
|---|---|---|---|
| 384 | 1,544 B | 776 B | 兩者都可能 inline |
| 768 | 3,080 B | 1,544 B | `vector` 超過 TOAST 閾值 |
| 1024 | 4,104 B | 2,056 B | `halfvec` 約在閾值邊緣 |
| 1536 | 6,152 B | 3,080 B | 兩者都超過閾值 |
| 3072 | 12,296 B | 6,152 B | `vector` 超過單一 page，且超過 HNSW 2000 維上限 |

PostgreSQL 的 TOAST 觸發點約在 tuple 超過 2 KB（`TOAST_TUPLE_THRESHOLD`，預設 page 的四分之一量級）時。也就是說，**768 維以上的 `vector` 欄位，在預設 storage 策略下基本都會被搬到 TOAST 表**，主表只留一個 external pointer。這不是異常，是設計；但它改變了三件事。

## 二、TOAST 對向量查詢的三個隱形稅

### 1. detoast：每次碰向量都要多讀一張表

距離運算需要完整的向量值。向量在 TOAST 裡，executor 就得依 pointer 去 TOAST 表把 chunk 撈回來重組（detoast），才做得了 `<=>`。HNSW 索引裡存的是索引自己的向量副本，圖遍歷本身不碰 heap；但只要查詢需要回 heap 取其他欄位、或做 exact search 全表算距離、或 re-rank，detoast 成本就出現。`EXPLAIN (ANALYZE, BUFFERS)` 裡它不會標成「TOAST」，只會表現為比預期多的 buffer 讀取——這也是它容易被漏看的原因。

### 2. planner 看不見 out-of-line 的大小

pgvector 官方 Troubleshooting 明講：planner 的成本估算不考慮 out-of-line storage，所以一張實際很大的表，在 planner 眼中可能「看起來很小」，平行掃描（parallel table scan）被低估、選不出來，exact search 因此跑成 serial scan。官方給的兩個解法是調低平行掃描門檻參數，或把向量改成 inline 儲存（`SET STORAGE PLAIN`）。換句話說，TOAST 在這裡扭曲的不是 I/O，是**計畫選擇**。

### 3. 預設不壓縮，TOAST 裡是完整大小

pgvector 型別的預設 storage 是 `EXTERNAL`（`vector` 自 0.6 起即如此），不是一般 varlena 常見的 `EXTENDED`：允許 out-of-line、但不嘗試壓縮。所以 1536 維向量進 TOAST 後仍是完整的 6152 bytes 切塊存放，沒有壓縮省下的空間，也沒有壓縮嘗試的 CPU。反過來說，若你手動把欄位改成 `EXTENDED` 或 `MAIN`，高熵的浮點數陣列多半壓不動，只會多付嘗試的 CPU。先查你的欄位實際是哪種 storage，不要用猜的：

```sql
SELECT attname, attstorage
FROM pg_attribute
WHERE attrelid = 'items'::regclass AND attnum > 0 AND NOT attisdropped;
-- p = PLAIN, e = EXTENDED, x = EXTERNAL, m = MAIN
```

## 三、三種儲存組合，代價各在哪

### `vector` + 預設 storage

主表 tuple 小，非向量欄位的掃描與更新便宜；代價是上面三個稅：detoast、planner 低估、TOAST 不壓縮的完整體積。適合向量查詢佔比低、表以一般 OLTP 欄位為主的場景。

### `halfvec`：先把 working set 砍半

官方 Scaling 建議的第一步就是「表格用 `halfvec` 取代 `vector`」。1536 維從 6152 B 降到 3080 B，heap、TOAST、HNSW 索引全部跟著變小，cache 裡能放的向量變多。附帶好處：HNSW/IVFFlat 的維度上限 `vector` 是 2000、`halfvec` 是 4000，3072 維的模型用 `vector` 建不了索引、用 `halfvec` 可以。

代價是精度：float16 的有效位數遠少於 float32，距離排序會跟著擾動。**這不能用感覺判斷，要量 recall**（方法在下一節）。如果 recall 掉太多，還有中間路線：表裡存 `vector`，只用 expression index 以 half 精度建索引（`USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops)`），查詢時也要寫同樣的 cast 表達式，planner 才會用那個索引。

### `STORAGE PLAIN`：把向量塞回 heap page

`PLAIN` 禁止壓縮與 out-of-line，向量直接住在主表 tuple 裡。官方說這是「best performance」的儲存方式，理由對應前面的稅：沒有 detoast、planner 看到的表大小是真的。

代價同樣真實：

- 1536 維 `vector` 一列就佔 6 KB 多，一個 8 KB page 基本只放一列。只查 id、title 的查詢也要把整頁讀進來，buffer cache 被向量擠滿。
- 更新其他欄位時，整列（含向量）都要寫新版本，WAL 與 vacuum 成本跟著放大；HOT update 的空間條件也更難滿足。
- tuple 必須塞得進單一 page：3072 維 `vector` 是 12,296 B，`PLAIN` 直接放不下，這條路不存在。

所以實務上常見的組合是 **`halfvec` + `STORAGE PLAIN`**：3080 B 一列，一頁約放兩列，避開 detoast 又不至於一頁一列。官方文件範例正是 `embedding halfvec(3) STORAGE PLAIN`。

| 組合 | detoast | planner 估算 | 非向量查詢成本 | 精度 |
|---|---|---|---|---|
| `vector` 預設 | 有 | 低估 out-of-line | 低 | 完整 |
| `halfvec` 預設 | 仍可能有 | 低估 | 低 | 降 |
| `vector` + PLAIN | 無 | 正確 | 高（一頁約一列） | 完整 |
| `halfvec` + PLAIN | 無 | 正確 | 中（一頁約兩列） | 降 |

## 四、驗證方法：自己跑，不要信別人的數字

以下腳本在裝了 pgvector 的 PostgreSQL 上可直接跑（Docker `pgvector/pgvector:pg18` 之類的 image 即可；版本先確認：`SELECT extversion FROM pg_extension WHERE extname = 'vector';`）。它建三張表灌同樣的隨機向量，比較大小分佈。**耗時與 buffer 數字本文不預填**，跑完把你的環境數字回填——別人的 benchmark 對你的資料分佈沒有意義。

```sql
CREATE EXTENSION IF NOT EXISTS vector;

-- 產生一支 1536 維隨機向量（文字組裝後 cast，避免 array 型別不一致）
CREATE OR REPLACE FUNCTION rand_vec1536() RETURNS vector(1536) AS $$
  SELECT ('[' || string_agg(random()::text, ',') || ']')::vector(1536)
  FROM generate_series(1, 1536);
$$ LANGUAGE sql VOLATILE;

CREATE TABLE vec_default (id bigint PRIMARY KEY, embedding vector(1536));
CREATE TABLE vec_plain   (id bigint PRIMARY KEY, embedding vector(1536) STORAGE PLAIN);
CREATE TABLE half_plain  (id bigint PRIMARY KEY, embedding halfvec(1536) STORAGE PLAIN);

INSERT INTO vec_default SELECT g, rand_vec1536() FROM generate_series(1, 20000) g;
INSERT INTO vec_plain   SELECT id, embedding FROM vec_default;
INSERT INTO half_plain  SELECT id, embedding::halfvec(1536) FROM vec_default;

-- 看大小：heap / TOAST / 總量分開看，不要只看 pg_total_relation_size
SELECT relname,
       pg_size_pretty(pg_relation_size(oid))       AS heap,
       pg_size_pretty(pg_relation_size(reltoastrelid)) AS toast,
       pg_size_pretty(pg_total_relation_size(oid)) AS total
FROM pg_class
WHERE relname IN ('vec_default', 'vec_plain', 'half_plain');

SELECT pg_column_size(embedding) FROM vec_default LIMIT 1;  -- 預期 6152
```

判讀方式：`vec_default` 的 heap 應該很小、TOAST 很大；`vec_plain` 相反且 heap 約為列數乘以一頁；`half_plain` 的 heap 約為 `vec_plain` 的一半量級。若結果不是這樣，先查 `attstorage` 與實際維度，不要急著調索引。

接著量查詢面。exact search（無索引）最能暴露 detoast 與平行掃描問題：

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id FROM vec_default
ORDER BY embedding <=> (SELECT embedding FROM vec_default WHERE id = 1)
LIMIT 10;
-- 對 vec_plain / half_plain 各跑一次，比較 buffers 與是否出現 Gather / Parallel Seq Scan
```

再建 HNSW，量 recall 而不是只量速度。官方建議的 recall 量法是拿 approximate 結果跟 exact 結果比：

```sql
CREATE INDEX ON half_plain USING hnsw (embedding halfvec_cosine_ops);

-- exact 基準（關掉 index scan）
BEGIN;
SET LOCAL enable_indexscan = off;
SELECT id FROM half_plain
ORDER BY embedding <=> (SELECT embedding FROM half_plain WHERE id = 1)
LIMIT 10;
COMMIT;

-- approximate：同查詢不關索引，兩份 id 清單重疊比例就是 recall@10 的近似觀察
-- hnsw.ef_search 預設 40，調高換 recall、付速度
SET hnsw.ef_search = 100;
```

實測要記錄的數字（待回填）：

| 指標 | vec_default | vec_plain | half_plain |
|---|---|---|---|
| heap / TOAST 大小 | 待回填 | 待回填 | 待回填 |
| exact search buffers 與耗時 | 待回填 | 待回填 | 待回填 |
| HNSW 索引大小 | 待回填 | 待回填 | 待回填 |
| recall@10（ef_search=40 / 100） | 待回填 | 待回填 | 待回填 |

## 五、篩選條件吃掉結果：iterative index scan

另一個「HNSW 之外」的常見症狀：查詢加了 `WHERE category_id = ?` 之後，`LIMIT 10` 只回來 3 列。原因是 HNSW 先依距離取候選、再套篩選，候選被篩掉就補不回來。pgvector 0.8 起有 iterative index scan：索引繼續往下掃，直到湊滿或碰到上限。

```sql
-- pgvector 1.0 起 HNSW 預設啟用 iterative scan；
-- 較舊版本需手動開啟：
SET hnsw.iterative_scan = strict_order;   -- 或 relaxed_order：容許輕微亂序，recall 較好
SET hnsw.max_scan_tuples = 20000;         -- 預設 20000，防止無止境掃描
```

注意版本差異：1.0 把 HNSW iterative scan 改為預設開啟，官方同時警告，帶距離篩選的查詢（`WHERE embedding <-> ? < 5 ORDER BY ... LIMIT`）可能因此變慢，建議改寫成 materialized CTE、先取最近鄰再在外層篩距離。升級前先盤點這種查詢形狀。篩選欄位本身也別忘了傳統手段：低選擇率用 B-tree 索引走 exact search、少數 distinct 值用 partial index、多租戶用 partition 隔離——這些官方都有範例，而且常常比調 HNSW 參數有效。

## 六、實務檢查清單

1. 先算大小：`4 * dims + 8`（或 halfvec 的 `2 * dims + 8`），超過約 2 KB 就假設它在 TOAST 裡，用 `pg_relation_size(reltoastrelid)` 證實，不要猜。
2. 查 `attstorage`，確認欄位實際 storage 策略；預設 `EXTERNAL`（x）不壓縮，手動改 `EXTENDED`/`MAIN` 只會多付壓不動的壓縮嘗試。
3. 表格優先考慮 `halfvec` 縮小 working set，但上線前用 exact vs approximate 量 recall@k，不接受「感覺沒差」。
4. 向量查詢是主要負載時評估 `STORAGE PLAIN`（常與 halfvec 搭配）；非向量欄位查詢/更新佔比高時，PLAIN 的一頁一列代價可能更貴。
5. 3072 維以上：`vector` 建不了 HNSW（上限 2000），用 `halfvec`（上限 4000）或 binary quantization + re-rank。
6. `EXPLAIN (ANALYZE, BUFFERS)` 看 buffer 數，不只看耗時；exact search 沒走平行掃描時，先懷疑 planner 低估 out-of-line 大小。
7. 篩選後結果不足：確認 pgvector 版本與 `hnsw.iterative_scan` 設定，並評估 partial index / partition。
8. 索引建置：先灌資料再建索引，`maintenance_work_mem` 給足讓圖在記憶體裡建（注意別把伺服器記憶體吃光），生產環境用 `CREATE INDEX CONCURRENTLY`。

## 結語

pgvector 的效能問題有一半不在圖演算法，而在「向量住在哪裡」。1536 維向量是 6 KB 的大欄位，它與 TOAST、planner、buffer cache 的互動，決定了 HNSW 參數調得再好也救不回來的那部分成本。先把儲存組合選對、用自己的資料量 recall 與 buffers，再去調 `ef_search`，順序不要反過來。

參考：[pgvector 官方文件](https://github.com/pgvector/pgvector)（Storing / Performance / Troubleshooting / Reference 各節）。
