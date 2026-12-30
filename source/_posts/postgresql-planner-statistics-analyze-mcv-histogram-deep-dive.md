---
photos:
    - "/images/og/postgresql-planner-statistics-analyze-mcv-histogram-deep-dive.png"
title: PostgreSQL Planner 統計資訊深度解析：ANALYZE 如何用 MCV 與 histogram 決定你的執行計畫
date: 2026-12-29 09:16:00
updated: 2026-12-30 09:16:00
tags: [PostgreSQL, Planner, Statistics, ANALYZE, Internals, Performance]
categories: [PostgreSQL, Internals]
keywords: PostgreSQL,planner statistics,ANALYZE,pg_stats,most_common_vals,histogram_bounds,n_distinct,default_statistics_target,extended statistics,CREATE STATISTICS,selectivity,correlation
description: "EXPLAIN 預估 rows 差一百倍時，問題通常不在 cost 參數，而在統計資訊。本文拆 ANALYZE 的抽樣、MCV、histogram、n_distinct 與 extended statistics，附可重現 SQL 與判讀方法。"
lang: zh-tw
---

## 前言：index 明明存在，planner 卻選了 seq scan

慢查詢排查最常見的誤判，是看到 `EXPLAIN` 沒走 index 就急著加 index 或調 `random_page_cost`。但 planner 選計畫的順序是反過來的：它先估「這個條件會回傳幾列」（selectivity × 表列數），再用估計列數去算每種計畫的 cost。**估計列數錯一個數量級，後面所有 cost 比較都是在錯誤的前提下做的**——該用 index scan 的選了 seq scan、該用 hash join 的選了 nested loop，都是這麼來的。

估計列數的原料就是統計資訊：`ANALYZE` 抽樣後寫進 `pg_statistic`、透過 `pg_stats` view 讀出來的那一組數字。站內的 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/) 把「預估 rows vs 實際 rows 差 10～1000 倍」列為最重要的訊號；本文把那條訊號背後的機制拆開：統計資訊到底存了什麼、planner 怎麼用、什麼時候它必然估錯、以及 extended statistics 能補哪一塊、補不了哪一塊。

先講結論：

- **統計資訊是抽樣估計，不是計數。** `ANALYZE` 預設只抽約 `300 × statistics_target` 列（預設 target 100，即約 30,000 列），表再大也一樣。稀有值在樣本裡可能根本沒出現。
- **單欄統計有五件套**：`null_frac`、`n_distinct`、MCV（most common values）清單、histogram、correlation。等值查詢靠 MCV 與 `n_distinct`，範圍查詢靠 histogram，index scan 的 cost 還要乘 correlation。
- **多欄條件預設假設彼此獨立**，selectivity 直接相乘。欄位相關時（city 與 zipcode、status 與 created_at）估計可以差兩個數量級，這是 extended statistics 存在的理由。
- **調高 statistics target 不是免費的**：`ANALYZE` 更慢、`pg_statistic` 更大、planner 每次規劃要處理的清單更長。正確做法是只對出問題的欄位調。

## 一、ANALYZE 實際做了什麼：抽樣，不是全表掃描

`ANALYZE` 收集表內容的統計資訊存入 `pg_statistic`（官方文件 ANALYZE 章節）。三個機制細節決定了它的行為邊界：

**抽樣大小由最大的 statistics target 決定。** 每欄的 target 預設來自 `default_statistics_target`（預設 100），可用 `ALTER TABLE ... ALTER COLUMN ... SET STATISTICS` 逐欄覆寫。target 同時是 MCV 清單的最大長度與 histogram 的最大 bin 數。樣本列數約為 `300 × 最大 target`——所以只要有一欄被調到 1000，整張表的 `ANALYZE` 就抽約 300,000 列，其他欄也跟著變慢。這是「只調一欄、整表 ANALYZE 變慢」的原因。

**表層級的列數也是估計。** `pg_class.reltuples` 與 `relpages` 不是即時更新的，由 `VACUUM`、`ANALYZE`、`CREATE INDEX` 等指令更新；獨立的 `ANALYZE`（非 `VACUUM ANALYZE`）因為只讀樣本，`reltuples` 是外推估計。大量匯入後還沒跑 `ANALYZE` 的表，planner 眼中的列數可能還停留在匯入前——這是「剛匯入完查詢計畫全錯、過一陣子自己好了」的典型成因（autovacuum 的 autoanalyze 最終會補上）。

**鎖很輕，但不是零成本。** `ANALYZE` 只取 `SHARE UPDATE EXCLUSIVE` 鎖，不擋讀寫；代價在 I/O 與 CPU：抽樣要跳讀隨機 page，extended statistics 與 expression 統計還要對樣本逐列求值。

判讀現況先看這三個地方：

```sql
-- 表層級：planner 以為這張表有幾列、多大
SELECT relname, reltuples::bigint AS est_rows, relpages
FROM pg_class
WHERE relname = 'orders';

-- 上次 ANALYZE 是什麼時候、autoanalyze 有沒有在跑
SELECT relname, last_analyze, last_autoanalyze,
       analyze_count, autoanalyze_count, n_mod_since_analyze
FROM pg_stat_user_tables
WHERE relname = 'orders';

-- 欄位層級統計（pg_stats 只顯示有權限讀的表）
SELECT attname, null_frac, n_distinct, correlation
FROM pg_stats
WHERE tablename = 'orders';
```

`n_mod_since_analyze` 很大而 `last_autoanalyze` 很舊，代表 autoanalyze 跟不上寫入速度或被關掉——先修這個，再談其他調校。

## 二、五件套：每個數字餵給哪種估計

`pg_stats` 每欄一列，核心欄位與用途如下（官方文件 Planner Statistics 章節）：

| 欄位 | 內容 | planner 用在哪 |
|---|---|---|
| `null_frac` | NULL 佔比 | `IS NULL` / `IS NOT NULL` 的 selectivity |
| `n_distinct` | distinct 值個數估計 | 等值查詢（值不在 MCV 時）、GROUP BY 列數估計 |
| `most_common_vals` / `most_common_freqs` | 最常見的值與其頻率 | 等值查詢命中清單時直接用頻率 |
| `histogram_bounds` | 等頻率分桶的邊界值 | 範圍查詢（`<`、`>`、`BETWEEN`）內插 |
| `correlation` | 物理順序與邏輯順序的相關係數（-1～1） | index scan 的隨機 I/O cost 估計 |

幾個容易讀錯的地方：

**`n_distinct` 為負數是比例，不是錯誤。** 大於 0 是估計的 distinct 個數；小於 0 表示「distinct 數 ÷ 總列數」的負值，用在 `ANALYZE` 認為 distinct 數會隨表成長的欄位。例如 `-1` 是唯一欄，`-0.5` 表示約一半列是 distinct。判讀時先看正負號再看大小。

**MCV 是偏斜分佈的救星，也是盲區的來源。** `status` 欄 99% 是 `'done'`、1% 是 `'pending'` 時，MCV 讓 `WHERE status = 'pending'` 的估計接近真實，而不是用 `1 / n_distinct` 平均掉。但 MCV 清單長度受 target 限制（預設最多 100 個值），且值必須在樣本裡出現夠多次才進得去——真正稀有但業務上關鍵的值（例如某個大客戶的 tenant_id）可能不在清單裡，估計就退回平均假設。

**Histogram 排除 MCV 的值，且只做等頻率分桶。** `histogram_bounds` 是把「非 MCV 的值」切成每個 bin 列數約相等的邊界。範圍查詢落在 bin 內部時 planner 用線性內插；分佈在 bin 內高度不均（例如時間欄位最近一週爆量）時，內插誤差就大。Histogram 也只存在於有排序意義的型別上。

**Correlation 決定 index scan 貴不貴。** 值接近 1 表示列的物理順序與欄位順序一致（典型是依時間 append 的表查 `created_at`），index scan 幾乎是循序讀；接近 0 表示完全打散，每回傳一列可能跳一個 page，planner 會把 index scan 的 cost 算得很貴而偏好 seq scan 或 bitmap scan。大量 UPDATE 把列打散後 correlation 下降，是「同一查詢慢慢變慢、REINDEX 也沒用」的原因之一——問題在 heap 的物理順序，要靠 `CLUSTER` 或重建表（見 [PostgreSQL 19 REPACK](/postgresql-19-repack-concurrently/) 的表重寫代價討論）。

## 三、估計為什麼錯：四種典型失效模式

把失效模式分類，才知道該修哪一層：

1. **統計過期。** 資料分佈已變、統計還停在上次 `ANALYZE`。症狀：估計與實際差固定倍數，且最近有大量寫入或分佈突變。修法：手動 `ANALYZE` 驗證，長期靠調整 autoanalyze 門檻（`autovacuum_analyze_scale_factor` 預設 0.1，大表 10% 才觸發可能太遲）。
2. **抽樣盲區。** 稀有值不在樣本或進不了 MCV。症狀：查常見值估計準、查稀有值估計差很多。修法：只對該欄調高 statistics target 後重新 `ANALYZE`。
3. **欄位相關、獨立假設破功。** 多欄 AND 條件的 selectivity 被直接相乘。症狀：單欄條件估計都準，合起來差一兩個數量級。修法：extended statistics（下一節）。
4. **planner 根本沒有統計可用。** 表達式條件（`WHERE lower(email) = ...`）在沒有 expression 統計或 expression index 時，planner 只能用預設 selectivity 猜。症狀：估計列數是整齊的預設比例。修法：建 expression index（index 本身會收集該表達式的統計）或 expression extended statistics。

注意第 4 種與 [PostgreSQL 18 AIO 與 Skip Scan 深度解析](/postgresql-18-async-io-skip-scan-deep-dive/) 的關係：skip scan 是否划算取決於前導欄 distinct 數的估計，統計不準時 planner 對 skip scan 的成本判斷也會跟著歪。

## 四、Extended statistics：補多欄相關，補不了 join

`CREATE STATISTICS` 建立的 extended statistics 有三種 multivariate 類型（官方文件 CREATE STATISTICS 章節），省略類型時三種全建：

| 類型 | 記錄什麼 | 修哪種估計 |
|---|---|---|
| `dependencies` | 欄位間的函數相依程度（如 zipcode 決定 city） | 多欄等值 AND 的 selectivity |
| `ndistinct` | 多欄組合的 distinct 數 | 多欄 `GROUP BY` 的列數估計 |
| `mcv` | 多欄值組合的 MCV 清單與頻率 | 常見組合的等值/範圍估計，含不存在組合的上界 |

另外還有單一 expression 的形式 `CREATE STATISTICS ON (expression) FROM table`，給表達式條件一份自己的統計。

```sql
-- city 與 zipcode 高度相關：單欄統計會把 selectivity 乘兩次
CREATE STATISTICS orders_city_zip_stats (dependencies, mcv)
    ON city, zipcode FROM orders;

-- 建完必須 ANALYZE 才有資料
ANALYZE orders;

-- 查已建的 extended statistics
SELECT stxname, stxkind
FROM pg_statistic_ext
WHERE stxrelid = 'orders'::regclass;
```

兩個邊界要先講清楚，免得建了沒用還以為是 bug：

- **Extended statistics 目前不用於 join 的 selectivity 估計**（官方文件明載）。它修的是同一張表內多欄條件與 GROUP BY，join 估計錯要從 join 欄位的單欄統計與資料分佈下手。
- **它跟著 `ANALYZE` 更新、也吃抽樣誤差。** 組合數很多時（例如三欄各 1000 種值），樣本覆蓋不了組合空間，MCV 清單只能涵蓋最常見的組合；這時 dependencies 通常比 mcv 更划算。

## 五、可重現實驗：親手製造一次估計錯誤再修好

以下腳本在測試庫跑即可，重點看每一步 `EXPLAIN` 的估計列數如何變化；本文不附實測數字，請以你環境的輸出為準。

```sql
CREATE TABLE stats_demo (city text, zipcode text, status text);

-- city 與 zipcode 完全相關；status 高度偏斜
INSERT INTO stats_demo
SELECT CASE WHEN g % 2 = 0 THEN 'Taipei' ELSE 'Kaohsiung' END,
       CASE WHEN g % 2 = 0 THEN '100'    ELSE '800'       END,
       CASE WHEN g % 100 = 0 THEN 'pending' ELSE 'done' END
FROM generate_series(1, 200000) AS g;

ANALYZE stats_demo;

-- 單欄：估計應接近真實（pending 約 1%）
EXPLAIN SELECT * FROM stats_demo WHERE status = 'pending';

-- 多欄相關：Taipei 且 100 實際約 50%，
-- 獨立假設會估成 50% × 50% = 25%
EXPLAIN SELECT * FROM stats_demo
WHERE city = 'Taipei' AND zipcode = '100';

-- 建 extended statistics 後再估一次
CREATE STATISTICS stats_demo_city_zip (dependencies, mcv)
    ON city, zipcode FROM stats_demo;
ANALYZE stats_demo;

EXPLAIN SELECT * FROM stats_demo
WHERE city = 'Taipei' AND zipcode = '100';

-- 看 planner 實際用的原料
SELECT attname, n_distinct, most_common_vals, most_common_freqs
FROM pg_stats WHERE tablename = 'stats_demo';
```

判讀順序：先確認單欄估計準不準（不準是統計過期或抽樣問題），再看多欄組合（單欄準、組合不準才是 extended statistics 的場景）。順序反了，會建一堆沒用的 statistics 物件。

調高單欄 target 的正確姿勢：

```sql
-- 只調出問題的欄位，不要全域調 default_statistics_target
ALTER TABLE orders ALTER COLUMN tenant_id SET STATISTICS 500;
ANALYZE orders;
```

代價要算進去：target 500 意味著該欄 MCV 與 histogram 最多 500 項，且因為樣本大小由最大 target 決定，這張表的 `ANALYZE` 抽樣從約 30,000 列變約 150,000 列。寬表、欄位多的表全域調高 target，`ANALYZE` 時間與 `pg_statistic` 體積會一起膨脹，planner 規劃時間也會變長——這是拿規劃時間換估計精度，只在估計錯誤真的造成計畫錯誤時才值得。

## 六、實務檢查清單

- [ ] `EXPLAIN (ANALYZE, BUFFERS)` 先比估計 rows 與實際 rows；差 10 倍以上先查統計，不要先加 index 或調 cost 參數（流程見 [效能調校實戰](/postgresql-performance-troubleshooting-playbook/)）。
- [ ] 查 `pg_stat_user_tables` 的 `last_autoanalyze` 與 `n_mod_since_analyze`，確認 autoanalyze 跟得上寫入；大表考慮調低 `autovacuum_analyze_scale_factor` 或逐表設定。
- [ ] 查 `pg_stats`：查詢值在不在 `most_common_vals`、`n_distinct` 正負號是否符合預期、histogram 邊界是否涵蓋查詢範圍。
- [ ] index scan 被棄用時看 `correlation`：接近 0 是物理順序問題，REINDEX 修不好。
- [ ] 單欄準、多欄組合不準 → 建 `dependencies`/`mcv` extended statistics 並 `ANALYZE`；join 估計錯不要指望它。
- [ ] 表達式條件估計是預設猜測 → expression index 或 expression statistics 二選一。
- [ ] 只對出問題的欄位 `SET STATISTICS`，調完重新 `ANALYZE` 並比較估計與規劃時間，不要全域調高 `default_statistics_target`。
- [ ] 大量匯入或分佈突變後手動 `ANALYZE`，不要等 autoanalyze 的門檻。

統計資訊是 planner 的眼睛：index、cost 參數、平行度都是在它給的列數估計上做決策。先確認眼睛看得準，再談其他調校——順序對了，很多「planner 很笨」的案例會自己消失。更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)；index 本體的空間管理見 [B-tree 去重與 Index Bloat 深度解析](/postgresql-btree-deduplication-index-bloat-deep-dive/)。

## 參考資料

- [PostgreSQL 18 Documentation — ANALYZE](https://www.postgresql.org/docs/18/sql-analyze.html)
- [PostgreSQL 18 Documentation — Planner Statistics](https://www.postgresql.org/docs/18/planner-stats.html)
- [PostgreSQL 18 Documentation — CREATE STATISTICS](https://www.postgresql.org/docs/18/sql-createstatistics.html)
- [PostgreSQL 18 Documentation — pg_stats](https://www.postgresql.org/docs/18/view-pg-stats.html)

延伸閱讀：本文說 ANALYZE 的鎖很輕，完整的 8 種 table lock mode 與衝突表見 [Lock Manager 深度解析：wait queue、soft block 與 deadlock](/postgresql-lock-manager-deadlock-pg-locks-deep-dive/)。
