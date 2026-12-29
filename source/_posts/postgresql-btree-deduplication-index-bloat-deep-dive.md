---
photos:
    - "/images/og/postgresql-btree-deduplication-index-bloat-deep-dive.png"
title: PostgreSQL B-tree 去重與 Index Bloat 深度解析：posting list、bottom-up deletion 與 REINDEX CONCURRENTLY 的代價
date: 2026-12-28 09:16:00
updated: 2026-12-29 09:16:00
tags: [PostgreSQL, Index, B-tree, Vacuum, Internals, Performance]
categories: [PostgreSQL, Internals]
keywords: PostgreSQL,B-tree,deduplication,deduplicate_items,posting list,index bloat,bottom-up index deletion,REINDEX CONCURRENTLY,fillfactor,pageinspect,pgstatindex
description: "低基數欄位的 B-tree 為什麼沒有想像中大、更新頻繁的 index 又為什麼只漲不縮？本文拆 posting list 去重、bottom-up deletion 兩道增量清理，與 REINDEX CONCURRENTLY 的兩次掃描代價，附可重現 SQL。"
lang: zh-tw
---

## 前言：刪掉九成資料，index 還是原來大小

PostgreSQL 維運有兩個看似矛盾的觀察。第一個：`status` 欄位只有三種值、幾千萬列，建出來的 B-tree 卻比「每列一份 key」的估算小很多。第二個：一張表刪掉九成資料、VACUUM 也跑完了，表檔案或許縮了，index 卻幾乎沒變小，直到有人跑 `REINDEX` 才一次掉下來。

兩個現象是同一套機制的兩面：**B-tree leaf page 的空間管理是增量的、懶的**。它用 deduplication（去重）把重複 key 壓成 posting list，用 bottom-up deletion 增量清掉更新留下的舊 index tuple；但它不會主動把半空的 page 還給作業系統。理解這三件事，你才知道什麼時候該等它自己清、什麼時候該 `REINDEX CONCURRENTLY`、什麼時候問題根本不在 index。

更新為什麼會製造 index 垃圾，先看 [postgresql HOT (heap only tuple) update 深入淺出](/postgresql-hotupdate-vacuum/)：HOT 成立時 index 不動，HOT 不成立時每個 index 都要新增一筆指向新版本的 entry。Index entry 沒有可見性資訊、要靠 visibility map 的故事見 [Visibility Map 與 Heap Fetches 深度解析](/postgresql-visibility-map-index-only-scan-heap-fetches/)；表本體的膨脹回收見 [PostgreSQL 19 REPACK：不用停機回收表膨脹，代價是什麼？](/postgresql-19-repack-concurrently/)；整體排查流程見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)。更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)。

先講結論，後面再證明：

- **Deduplication（PostgreSQL 13+，預設開啟）**把 leaf page 上 key 完全相同的多筆 index tuple 合併成一筆 posting list tuple：key 只存一份，後面跟一串排序過的 heap TID。低基數欄位（status、tenant_id、boolean）的 index 因此小得多，掃描也少讀 page。
- **Bottom-up index deletion（PostgreSQL 14+）**在 page 即將因「版本 churn」split 時，增量刪掉同一邏輯列的舊版本 entry。它是 VACUUM 之外第二道清理，專治「UPDATE 沒改到 index 欄位、卻每個 index 都多一筆」的累積。
- 兩者都不回收「半空 page」。大量刪除後 index 不縮小是設計，不是 bug；要把空間真的還回去只能重建（`REINDEX`），而 `REINDEX CONCURRENTLY` 的代價是兩次全表掃描加等待舊交易，失敗還會留下 invalid index 要清理。

## 一、Posting list：key 存一份，TID 排一串

普通 B-tree leaf tuple 是 `(key, heap TID)` 一對一。Deduplication 把同一 leaf page 上 key 完全相同的一組 tuple 合併：

```text
去重前:  ('open', TID1) ('open', TID2) ('open', TID3) ('open', TID4)
去重後:  ('open', [TID1, TID2, TID3, TID4])   -- 一筆 posting list tuple
```

幾個機制細節決定了它的實際效果（官方文件 B-Tree Implementation 章節）：

- **Duplicate 的定義是全部 key 欄位都相同。** `(status, region)` 複合 index 只合併兩欄都一樣的列；`status` 相同但 `region` 不同不算。設計複合 index 時把低基數欄位放前面，去重收益與 prefix 查詢收益是同一件事。
- **NULL 也算 duplicate。** 即使 SQL 語意上 `NULL = NULL` 不是 true，物理層仍把 NULL key 合併成 posting list——`IS NULL` 查詢一樣受益。
- **去重是懶的。** 一般 INSERT 不會每次都維護 posting list；只有當新 tuple 塞不進 leaf page、且先試的 index tuple deletion 也騰不出空間時，才做一輪 deduplication pass 把同頁重複 key 合併，騰出空間避免 split。換句話說，posting list 是「page 滿了才壓縮」，不是「寫入時即時壓縮」——剛建好或剛大量寫入的 index，物理形狀可能還沒到最緊湊。
- **建 index 時則是主動的。** `CREATE INDEX` / `REINDEX` 讀的是排序過的輸入，會在寫入 leaf page 前就把同 key 分組合併成 posting list。所以重建後的 index 通常是它最緊湊的形狀，這也是「REINDEX 後變小」的一部分原因，不全是清垃圾。
- **Unique index 也能去重，但有啟發式門檻。** Unique index 理論上沒有重複 key，實務上卻有：同一邏輯列的舊版本 entry（UPDATE 留下的 churn）在清理前與新版本 key 相同。官方文件指出 unique index 的 dedup 會先用 heuristic 判斷這一輪值不值得做，沒把握就直接 split，避免白燒 CPU；它與 bottom-up deletion 互補，長交易釘住 horizon、垃圾清不掉時尤其有用。

代價面：讀取 posting list 不比讀普通 tuple 貴（官方文件明說 read-only 工作負載沒有懲罰）；寫入面，幾乎沒有重複 key 的 index（例如 UUID 主鍵）會付一筆小的固定檢查成本。真的介意可以 per-index 關閉：

```sql
CREATE INDEX orders_status_idx ON orders (status)
  WITH (deduplicate_items = off);

-- 既有 index 改設定只影響之後的寫入行為，
-- 已存在的 posting list 不會被拆開；要全面生效需 REINDEX
ALTER INDEX orders_status_idx SET (deduplicate_items = off);
```

## 二、哪些 index 不能去重：先查再怪它沒生效

Deduplication 不是所有 B-tree 都能用，安全性在 `CREATE INDEX` / `REINDEX` 時判定。官方文件列的限制，實務上最常踩到這幾條：

| 情況 | 為什麼不能 |
|---|---|
| `INCLUDE` 欄位的 covering index | INCLUDE 欄位不參與排序、每列值不同，合併會遺失它們——**永遠不能去重** |
| `numeric`、`jsonb` | 相等但顯示 scale 不同的值（如 `1.0` 與 `1.00`）必須保留區別；jsonb 內部用 numeric |
| `float4` / `float8` | `-0` 與 `0` 等相等但位元不同的值要保留 |
| text/varchar/char + nondeterministic collation | 不同字串被判定相等，合併會遺失原值 |
| 容器型別（composite、array、range） | 實作限制，官方文件說未來版本可能解除 |

第一條最值得記住：你在 [Visibility Map 文](/postgresql-visibility-map-index-only-scan-heap-fetches/) 裡學到用 `INCLUDE` 做 covering index 換 index-only scan，代價之一就是放棄去重。低基數 key + INCLUDE 寬欄位的 index，物理大小可能比預期大一截——這不是膨脹，是你買的東西。評估 covering index 時把這筆算進去。

查一個 index 目前的 storage parameter：

```sql
SELECT indexrelid::regclass AS index_name,
       pg_size_pretty(pg_relation_size(indexrelid)) AS size,
       (SELECT reloptions FROM pg_class WHERE oid = indexrelid) AS options
FROM pg_stat_user_indexes
WHERE relname = 'orders'
ORDER BY pg_relation_size(indexrelid) DESC;
```

注意 `reloptions` 為 NULL 代表用預設值（`deduplicate_items = on`、`fillfactor = 90`，B-tree 預設）。`fillfactor` 是另一回事：它決定建 index 與右端成長時 leaf page 填多滿，留空間給後續插入減少 split；它不影響去重，兩者不要混為一談。

## 三、Bottom-up deletion：VACUUM 之外的第二道清理

去重壓的是「同 key 多列」；另一種 index 垃圾是「同列多版本」。UPDATE 改了任何一欄、且 HOT 不成立時（改到 index 欄位、或原 page 沒空間），每個 index 都新增一筆指向新 heap 版本的 entry，舊 entry 留在原地等清理。對 index 而言它不知道這是同一邏輯列的兩個版本，每筆 entry 都是獨立物件。

傳統清理靠 VACUUM：autovacuum 達到表級門檻後掃描 heap、收集 dead TID，再逐一清每個 index。這是「由上而下」、批次的。PostgreSQL 14 起 B-tree 多了**由下而上**的增量清理：

- 觸發點是預期的「version churn page split」——新 entry 塞不進 leaf page、且判斷這一頁的擁擠主要來自舊版本累積時，先做一輪 bottom-up deletion pass，刪掉疑似垃圾的舊版本 entry，能避免 split 就不 split。
- 它只處理「UPDATE 沒有邏輯修改到」的 index：若這次 UPDATE 改的正是這個 index 的 key，舊 entry 的 key 與新 entry 不同、散在不同 page，集中清理無從下手，這種 churn 只能等 VACUUM。
- 它沒有強保證：不保證最舊的垃圾 entry 多老。官方文件明說，完整的「clean sweep」最終仍需要 VACUUM。Bottom-up deletion 的價值是把平均與最壞的版本數壓低，讓 index scan 不必在一堆死 entry 裡翻找，延遲更平穩。

實務推論：更新頻繁但很少改 index key 的表（例如訂單狀態機以外的欄位一直被寫），index 大小會在一個區間內自我平衡，不必排程 REINDEX；反過來，每次 UPDATE 都改 index key 的表，churn 散佈全樹，靠 autovacuum 節奏與 HOT 條件（fillfactor 留空間、少在常更新欄位建 index）才是正解，REINDEX 只是事後收拾。

## 四、Index bloat 的真身：半空 page 不還給 OS

把前兩節合起來，bloat 的判讀就清楚了。B-tree 會重用完全空掉的 page，但「只剩幾筆 key 的半空 page」會一直佔著。大量 DELETE 後每頁都半空，index 檔案大小不變、但有效密度腰斬——這就是 index bloat。它不影響正確性，影響的是掃描要讀的 page 數與 cache 效率。

先量測再動手。`pageinspect` 擴充套件提供 index 層級統計（需要安裝擴充套件與適當權限）：

```sql
CREATE EXTENSION IF NOT EXISTS pageinspect;

-- avg_leaf_density: leaf page 平均填滿率（百分比）
-- leaf_fragmentation: leaf page 在檔案中的碎片程度
SELECT * FROM pgstatindex('orders_status_idx');
```

判讀原則：`avg_leaf_density` 接近 fillfactor 預設的 90 附近屬健康；長期低於一半、且表經歷過大量刪除或 key 大搬家，才考慮重建。不要只看 index 絕對大小——大而密的 index 是正常的，大而疏的才是 bloat。本文不附實測數字，密度門檻請對照你自己的 fillfactor 設定與工作負載。

也要分清 bloat 與「index 本來就該這麼大」：INCLUDE 欄位、低去重率的 key、fillfactor 刻意調低，都是設計選擇。REINDEX 只能回收前者，回收不了後者——重建完大小一樣，還白付兩次掃描。

## 五、REINDEX CONCURRENTLY：不擋寫入的代價清單

決定重建後，生產環境幾乎都用 `CONCURRENTLY`（PostgreSQL 12+）。它不拿擋寫入的鎖，代價寫在官方文件的步驟裡：

1. 在 catalog 建立新 index 定義，對 table 與 index 拿 session 級 `SHARE UPDATE EXCLUSIVE` 鎖（擋 schema 變更，不擋讀寫）。
2. **掃描 table 兩次**：第一次建新 index，第二次補上期間被 INSERT/UPDATE/DELETE 改動的列；中間要等舊交易結束。
3. 交換新舊 index、等還在用舊 index 的查詢結束、drop 舊 index、釋放鎖。

處置要點：

- **磁碟要先算。** 重建期間新舊兩份 index 同時存在，尖峰空間約是該 index 大小的兩倍（加上 WAL）。磁碟只剩一份 index 空間時不要啟動。
- **不能放在 transaction block 裡**，也不能對 system catalog 用；exclusion constraint 的 index 不支援 concurrently。
- **失敗會留 invalid index。** 唯一性衝突、取消、當機都可能留下標記 INVALID 的新 index：它不被查詢使用、但仍吃寫入維護成本。名字以 `ccnew` 結尾的是失敗的新 index，`DROP INDEX` 後重跑；以 `ccold` 結尾的是沒 drop 掉的舊 index，確認新 index 已生效後 drop 它。定期巡檢 invalid index 是基本功：

```sql
SELECT indexrelid::regclass AS invalid_index, indrelid::regclass AS table_name
FROM pg_index
WHERE NOT indisvalid;
```

- **長交易會拖住它。** 等待舊交易結束是步驟的一部分；一個 idle in transaction 釘住的不只是 VACUUM（見 [Snapshot 與 xmin Horizon 文](/postgresql-snapshot-xmin-horizon-deep-dive/)），也會讓 REINDEX CONCURRENTLY 卡在等待階段、兩份 index 一直佔著磁碟。啟動前先查 `pg_stat_activity` 有沒有老交易。

普通 `REINDEX`（不加 CONCURRENTLY）只掃一次、較便宜，但鎖住寫入直到完成——維護窗口夠大、index 不大時它反而是對的選擇。選哪個是停機時間與資源的取捨，不是新舊之分。

## 六、可重現實驗：親手看去重與 bloat

在測試 cluster 跑（數字依環境而異，本文只給形狀判讀，不編造結果）：

```sql
CREATE TABLE dedup_demo (id bigint, status text, payload text);
INSERT INTO dedup_demo
SELECT g, (ARRAY['open','paid','closed'])[1 + g % 3], md5(g::text)
FROM generate_series(1, 300000) AS g;

CREATE INDEX dedup_on_idx  ON dedup_demo (status);
CREATE INDEX dedup_off_idx ON dedup_demo (status)
  WITH (deduplicate_items = off);

SELECT indexrelid::regclass, pg_size_pretty(pg_relation_size(indexrelid))
FROM pg_stat_user_indexes WHERE relname = 'dedup_demo';
-- 預期形狀: dedup_on 明顯小於 dedup_off（key 只存一份 + TID 串）
```

再製造 bloat 並觀察三個階段的大小：

```sql
DELETE FROM dedup_demo WHERE id % 10 <> 0;   -- 刪九成
VACUUM dedup_demo;
-- 量一次大小: 預期 index 幾乎沒縮（半空 page 不還 OS）
REINDEX INDEX CONCURRENTLY dedup_on_idx;
-- 再量一次: 預期明顯縮小（重建 + 建置時主動去重）
```

若你的環境結果形狀不同，先檢查：index 是否含 INCLUDE 欄位、key 型別是否在不能去重清單、刪除是否均勻打散（集中刪一段 key 範圍會整頁空掉被重用，bloat 反而輕）。

## 七、實務檢查清單

- [ ] 低基數欄位 index 比預期大時，先查是否用了 `INCLUDE`（永遠不能去重）或 key 型別在限制清單（numeric/jsonb/float/nondeterministic collation），再懷疑 bloat。
- [ ] 複合 index 把低基數欄位放前面，去重與 prefix 查詢同時受益；duplicate 的定義是全部 key 欄位相同。
- [ ] 幾乎無重複 key 的寫入密集 index，可評估 `deduplicate_items = off` 省固定檢查成本；改設定不拆既有 posting list，要全面生效需 REINDEX。
- [ ] 更新頻繁的表先看 HOT 比例與是否常改 index key：前者決定 churn 量，bottom-up deletion 只幫得上沒改 key 的 index。
- [ ] 判斷 bloat 用 `pgstatindex` 的 `avg_leaf_density` 對照 fillfactor，不要只看 index 絕對大小；大而密是健康，大而疏才重建。
- [ ] `REINDEX CONCURRENTLY` 前算磁碟（新舊兩份並存）、查長交易與 idle in transaction；它掃兩次表、不能放 transaction block。
- [ ] 定期巡檢 `pg_index.indisvalid = false` 的 invalid index，依 `ccnew`/`ccold` 後綴處置，不要讓它默默吃寫入成本。
- [ ] 大量刪除後 index 不縮小是設計（半空 page 不還 OS）；排程 REINDEX 前先確認密度真的低，不要把例行重建當保養。

## 參考資料

- [PostgreSQL 文件：B-Tree Implementation（Bottom-up Index Deletion / Deduplication）](https://www.postgresql.org/docs/18/btree-implementation.html)
- [PostgreSQL 文件：REINDEX（Rebuilding Indexes Concurrently）](https://www.postgresql.org/docs/18/sql-reindex.html)
- [PostgreSQL 文件：Routine Reindexing](https://www.postgresql.org/docs/18/routine-reindex.html)
- [PostgreSQL 文件：pageinspect（pgstatindex / bt_page_stats）](https://www.postgresql.org/docs/18/pageinspect.html)
- 原始碼：`src/backend/access/nbtree/README`、`src/backend/access/nbtree/nbtdedup.c`（去重與 bottom-up deletion 實作）

延伸閱讀：planner 決定要不要走這個 index，靠的是統計資訊估計——[Planner 統計資訊深度解析：ANALYZE 如何用 MCV 與 histogram 決定你的執行計畫](/postgresql-planner-statistics-analyze-mcv-histogram-deep-dive/)。
