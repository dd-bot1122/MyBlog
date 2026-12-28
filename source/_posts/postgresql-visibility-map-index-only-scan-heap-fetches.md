---
photos:
    - "/images/og/postgresql-visibility-map-index-only-scan-heap-fetches.png"
title: PostgreSQL Index Only Scan 為什麼還在讀 Heap？Visibility Map 與 Heap Fetches 深度解析
date: 2026-12-24 09:16:00
updated: 2026-12-28 09:16:00
tags: [PostgreSQL, Vacuum, MVCC, Index, Autovacuum]
categories: [PostgreSQL, Vacuum]
keywords: PostgreSQL,index only scan,visibility map,heap fetches,all-visible,all-frozen,relallvisible,pg_visibility,covering index,autovacuum
description: "Index Only Scan 不是保證不讀 heap：index entry 沒有 xmin/xmax，可見性要靠 visibility map 的 all-visible bit。本文拆 VM 兩種 bit、誰設定誰清除、planner 如何用 relallvisible 估成本，附可重現 SQL。"
lang: zh-tw
---

## 前言：計畫寫 Index Only，Heap Fetches 卻跟回傳列數一樣多

你照最佳實務建了 covering index，查詢的欄位全在 index 裡，`EXPLAIN ANALYZE` 也如願出現 `Index Only Scan`。然後你看到下一行：

```text
Index Only Scan using orders_customer_idx on orders (...)
  Index Cond: (customer_id = 42)
  Heap Fetches: 5120
```

回傳 5,120 列，Heap Fetches 也是 5,120——每一列都回 heap 讀了一次。Index Only Scan 的「Only」是**可能性**，不是保證。決定這次掃描到底省不省的，不是 index 定義，而是另一份你平常不會看的資料結構：**visibility map（VM）**。

dead tuple 回收與 autovacuum 觸發條件見 [Postgresql AutoVacuum 介紹](/postgresql-autovacuum/)，同頁更新如何避開 index 見 [postgresql HOT (heap only tuple) update 深入淺出](/postgresql-hotupdate-vacuum/)，all-frozen bit 背後的 freeze 機制見 [PostgreSQL XID Wraparound 深度解析](/postgresql-xid-wraparound-freeze-deep-dive/)，整體排查方法見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)；更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)。

先講結論，後面再證明：

- PostgreSQL 的 index entry 只有 key 與指向 heap 的 TID，**沒有 `xmin`/`xmax`**，所以 index 本身無法回答「這一列對我的 snapshot 可不可見」。Index Only Scan 能跳過 heap，靠的是 VM 用一個 bit 證明「這一整頁對所有交易都可見」。
- VM 的 all-visible bit **在 PostgreSQL 18 以前日常運作中只有 VACUUM 會設定（`COPY ... FREEZE` 是特殊路徑），任何寫入該頁的操作都會清除**；PostgreSQL 19 起，讀取資料的查詢在 on-access pruning 時也能把頁面標記為 all-visible。所以 covering index 的效益會隨寫入衰減、隨 vacuum（PG19 還包括讀取時的 pruning）恢復——它本質上是 vacuum 節奏的函數，不是 index 的靜態屬性。
- Planner 用 `pg_class.relallvisible / relpages` 估計「有多少比例的 heap fetch 可以省」，這個數字只在 VACUUM/ANALYZE 時更新。VM 實際狀態與 planner 認知脫節時，你會同時遇到執行慢與計畫選錯兩個問題。

## 一、為什麼 index 回答不了可見性

MVCC 下，一列資料可能同時存在多個版本。判斷某個版本對目前交易可不可見，要看 heap tuple header 裡的 `xmin`（誰插入）、`xmax`（誰刪除/更新/鎖定），再對照 snapshot。這些資訊只存在 heap 裡。

Index entry 存的是 key 值與 TID（block number + item offset）。它不存交易資訊，原因很實際：如果每個 index entry 都要跟著 tuple 的可見性狀態更新，每次 UPDATE/DELETE 就得改所有 index——那正是 HOT update 想避開的成本。所以 PostgreSQL 選擇讓 index 對可見性「無知」，普通 Index Scan 找到 entry 後一律回 heap 驗證。

Index Only Scan 的前提有兩個，官方文件寫得很清楚：

1. Index 類型支援回傳欄位值：B-tree 一律支援，GiST/SP-GiST 部分 opclass 支援，其他類型不支援。
2. 查詢引用的所有欄位都在 index 裡（含 `INCLUDE` 欄位）。

滿足這兩點，值可以從 index 拿。但可見性問題還在：executor 每拿到一個 entry，要先問 VM「TID 指向的那一頁是不是 all-visible」。是，就直接回傳 index 裡的值；不是，就回 heap 讀 tuple、檢查 `xmin`/`xmax`，跟普通 Index Scan 做同一件事，並把 `Heap Fetches` 加一。

注意 `Heap Fetches` 計的是**列數**，不是頁數：同一頁有 100 列符合條件且 bit 未設，計數就是 100，但實際 I/O 可能只有一頁（其餘命中 buffer cache）。判讀時要跟 `EXPLAIN (ANALYZE, BUFFERS)` 的 `Buffers: shared hit/read` 一起看：Heap Fetches 高但全是 hit，成本主要是 CPU 與 buffer pin；read 也高，才是真的在做隨機 I/O。

## 二、Visibility Map 的結構：每頁兩個 bit

VM 是每張 heap table 旁邊的一個 fork 檔案（檔名後綴 `_vm`），index 沒有 VM。它對每個 heap page 存兩個 bit：

| Bit | 意義 | 誰用 |
|---|---|---|
| all-visible | 該頁所有 tuple 對所有目前與未來交易都可見 | Index Only Scan 跳過 heap；一般 VACUUM 跳過該頁 |
| all-frozen | 該頁所有 tuple 都已 freeze | Aggressive vacuum 跳過該頁（見 XID wraparound 文） |

兩個 bit 意味著 1 byte 描述 4 個 heap page。以 8KB page 計，VM 大小約為 heap 的 1/32768（算術推導）；官方文件的說法是「比 heap 小四個數量級」，所以 VM 幾乎總是常駐 cache，查 bit 的成本可以忽略。Index Only Scan 的交易本質是：用一次 cache 內的 bit 查詢，換掉一次可能隨機的 heap page 存取。

除了 VM 裡的 bit，heap page header 裡還有一個 `PD_ALL_VISIBLE` bit，意義相同、存在頁面本身。兩者可能短暫不一致（例如 crash 後 PD_ALL_VISIBLE 已設而 VM bit 未設）；`pg_visibility` extension 可以同時看兩者，第五節會用。

## 三、誰設定、誰清除：VM 的生命週期

這是整篇文章最重要的一節，因為它解釋了所有實務症狀。

**設定：PostgreSQL 18 以前只有 VACUUM（`COPY ... FREEZE` 除外）。** VACUUM 掃過一頁、確認頁上所有 tuple 都已 commit 且比最舊的活躍 snapshot（xmin horizon）還舊、沒有 dead tuple 需要回收時，才能把 all-visible bit 設起來。PostgreSQL 19 新增 on-access VM setting：seq scan、tid range scan、sample scan、bitmap heap scan 與 index scan 讀 heap 時，若 pruning 後確認整頁 all-visible，查詢本身就能順手設定 VM bit，減少之後 vacuum 的工作；但這有避免額外 full-page image 的 heuristic，不是每次讀取都保證設定，vacuum 仍是可靠的設定路徑。推論有兩個：

- 有長交易釘住 xmin horizon 時，VACUUM 跑完也設不了 bit——頁上的 tuple 對那個舊 snapshot 還不算「對所有交易可見」。症狀是 autovacuum 一直跑、Heap Fetches 不降，跟 XID 文講的 horizon 釘子是同一個根源。
- `ANALYZE` 不設定 VM bit。它更新統計資訊，但不會讓 Heap Fetches 變少。Bulk load 後只跑 ANALYZE 就上線，是經典失誤。

**清除：任何寫入該頁的操作。** INSERT、UPDATE（包含不碰 index 的 HOT update）、DELETE 都會清除該頁的 all-visible bit；all-frozen bit 還會被列鎖（`SELECT ... FOR SHARE/UPDATE`）清除。粒度是**頁**，不是列：一頁有 200 列，其中 1 列被更新，整頁 200 列的 index-only 捷徑一起消失，直到下次 VACUUM。

把兩條規則合起來，covering index 的真實行為是：

- 剛 vacuum 完：Heap Fetches ≈ 0，查詢純走 index。
- 寫入持續進行：被寫過的頁比例上升，Heap Fetches 跟著爬。隨機更新打散在全表時，bit 清除速度遠快於資料變更比例——更新 1% 的列，可能清掉遠多於 1% 的頁。
- 下一次 autovacuum：bit 重新設回，效益恢復。

所以「Index Only Scan 慢」通常不是 index 建錯，而是**vacuum 節奏跟不上寫入形狀**。修 index 之前，先量 VM。

## 四、Planner 如何估價：relallvisible

Planner 在選計畫時不知道 VM 的即時狀態，它看 `pg_class` 的兩個欄位：`relpages`（總頁數）與 `relallvisible`（all-visible 頁數估計）。Index Only Scan 的 heap 存取成本，會依 `relallvisible / relpages` 的比例打折：比例越高，planner 認為越少列需要回 heap，計畫越便宜。

`relallvisible` 只在 VACUUM（與 ANALYZE）時更新，所以它是一個會過期的估計。兩個方向的脫節都會出事：

- **實際 VM 已被寫入清掉大半，relallvisible 還停在 vacuum 後的高水位**：planner 以為 index-only 很便宜，選了它，執行時 Heap Fetches 爆量。這是「計畫看起來對、跑起來慢」的典型形狀。
- **剛 bulk load + vacuum 完，relallvisible 還沒更新**：planner 低估 index-only 的好處，可能選 seq scan 或 bitmap scan。手動 `VACUUM` 後通常連帶更新，或補跑 `ANALYZE` 更新統計。

這也解釋了成本因子文裡那個現象：同樣的查詢、Index Only Scan 實際比較快、optimizer 卻選 table scan——除了成本參數，`relallvisible` 過期也是同類原因。見 [postgresql 執行計畫重要因子 (成本因子調教)](/postgresql-cost-factor-tuning/)。

## 五、可重現驗證：親手看 bit 設定與清除

以下腳本在測試環境可直接跑。數字依環境而異，重點是 Heap Fetches 的變化方向（預期值，非實測 benchmark）：

```sql
-- 測試表：關掉 autovacuum，避免它在實驗中途介入
CREATE TABLE vm_demo (id int, customer_id int, amount numeric, payload text)
  WITH (autovacuum_enabled = false);
INSERT INTO vm_demo SELECT g, g % 100, g * 1.5, repeat('x', 50)
FROM generate_series(1, 200000) g;
CREATE INDEX vm_demo_idx ON vm_demo (customer_id) INCLUDE (amount);

-- 1. 尚未 vacuum：VM bit 全未設，預期 Heap Fetches ≈ 回傳列數
EXPLAIN (ANALYZE, BUFFERS)
SELECT customer_id, amount FROM vm_demo WHERE customer_id = 42;

-- 2. VACUUM 後：bit 設定，預期 Heap Fetches = 0
VACUUM vm_demo;
EXPLAIN (ANALYZE, BUFFERS)
SELECT customer_id, amount FROM vm_demo WHERE customer_id = 42;

-- 3. 隨機更新少量列：被碰到的頁 bit 清除，Heap Fetches 回升
UPDATE vm_demo SET amount = amount + 1 WHERE id % 997 = 0;
EXPLAIN (ANALYZE, BUFFERS)
SELECT customer_id, amount FROM vm_demo WHERE customer_id = 42;
```

直接量 VM 狀態，不用猜：

```sql
-- 每張表的 all-visible 比例（planner 看的估計）
SELECT relname, relpages, relallvisible, relallfrozen,
       round(100.0 * relallvisible / nullif(relpages, 0), 1) AS pct_all_visible
FROM pg_class
WHERE relkind IN ('r', 'm') AND relpages > 0
ORDER BY relpages DESC
LIMIT 20;

-- 寫入量與上次 vacuum（判讀 bit 清除速度）
SELECT relname, n_tup_ins, n_tup_upd, n_tup_hot_upd, n_tup_del,
       n_ins_since_vacuum, last_autovacuum, last_vacuum
FROM pg_stat_user_tables
ORDER BY n_ins_since_vacuum DESC
LIMIT 20;

-- 精確 VM 狀態（需 pg_visibility extension；superuser 或 pg_stat_scan_tables 權限）
CREATE EXTENSION IF NOT EXISTS pg_visibility;
SELECT * FROM pg_visibility_map_summary('vm_demo');
```

判讀原則：`pct_all_visible` 低 + Heap Fetches 高 = VM 問題，先處理 vacuum 節奏；`pct_all_visible` 高但 Heap Fetches 仍高 = 查詢命中的列集中在少數未設 bit 的頁（例如熱門 customer 的資料剛被寫入），是資料分佈問題，不是全表問題；兩者都正常但還是慢，回去看 Buffers 與計畫本身。

## 六、Insert-only 表的陷阱與 autovacuum 調校

「沒有 dead tuple 就不用 vacuum」是 VM 時代最貴的誤解。Insert-only 表（log、事件、時序資料）沒有 update/delete，傳統 autovacuum 觸發條件（dead tuple 比例）永遠不成立，VM bit 就永遠不設，covering index 永遠在回 heap。

PostgreSQL 13 起有 insert-driven autovacuum 專門解這個：自上次 vacuum 後的 insert 數超過門檻就觸發。PostgreSQL 18 官方文件的公式：

```text
vacuum insert threshold = autovacuum_vacuum_insert_threshold
                        + autovacuum_vacuum_insert_scale_factor
                          * reltuples * (1 - relallfrozen / relpages)
```

預設 `autovacuum_vacuum_insert_threshold = 1000`、`autovacuum_vacuum_insert_scale_factor = 0.2`。算術例子：一張 1 億列、尚未 freeze 的表，門檻約為 1000 + 0.2 × 1 億 = 約 2,000 萬次 insert——也就是說，新寫入的約兩成資料在下次 vacuum 前都沒有 all-visible bit。如果你的查詢熱點正是最新資料（時序表最常見的形狀），Heap Fetches 會精準打在最熱的那段。

處置選項，依侵入性排序：

1. **Per-table 調低 insert scale factor**：`ALTER TABLE ... SET (autovacuum_vacuum_insert_scale_factor = 0.02)` 之類，代價是 vacuum 更頻繁、I/O 與 WAL 增加。大表先算 vacuum 成本再調，不要全域改。
2. **Bulk load 後手動 VACUUM**：匯入完成、開放查詢前跑一次，把 VM 一次設滿。這是成本最低、效果最確定的一步。
3. **時間分區**：舊分區不再寫入，vacuum 一次後 bit 永久成立；新分區小、vacuum 便宜。時序表用分區同時解 VM 與 retention，是結構性解法。
4. **接受 Heap Fetches**：如果 heap 頁大多在 cache（Buffers 以 hit 為主）且延遲可接受，covering index 仍省下排序與部分 I/O，不必為了 Heap Fetches = 0 過度 vacuum。指標是延遲與 I/O，不是計數歸零。

Update-heavy 表同理：調 `autovacuum_vacuum_scale_factor`（per-table）讓 vacuum 更勤，或接受 bit 衰減。不要用 `VACUUM FULL` 處理 VM 問題——它重寫全表、需要 AccessExclusiveLock，而你只需要普通 VACUUM 設 bit。

## 七、實務檢查清單

- [ ] 看到 Index Only Scan 先看 Heap Fetches 與 Buffers，不要只看節點名稱；Heap Fetches 計列數，Buffers 才反映真實 I/O。
- [ ] Heap Fetches 高時先查 `relallvisible / relpages` 與 `pg_visibility_map_summary`，確認是 VM 問題還是資料分佈問題，再決定改 index 還是改 vacuum。
- [ ] Bulk load / 大量匯入後，開放查詢前跑 VACUUM（不是只有 ANALYZE），把 all-visible bit 一次設滿。
- [ ] Insert-only 大表檢查 insert-driven autovacuum 門檻：用公式算門檻列數，對照查詢熱點是否落在未 vacuum 的新資料段；必要時 per-table 調低 `autovacuum_vacuum_insert_scale_factor`。
- [ ] Autovacuum 有跑但 Heap Fetches 不降：查長交易 / idle in transaction 釘住 xmin horizon（同 XID 文的三個釘子），VACUUM 設不了 bit 不是它的錯。
- [ ] 隨機更新型工作負載評估 covering index 前，先估 bit 清除速度：更新打散全表時 index-only 效益衰減快，index 的寫入放大成本可能不划算。
- [ ] 計畫選錯方向時檢查 `relallvisible` 是否過期：剛 vacuum 完補 ANALYZE；長期高估則代表 vacuum 間隔太長。
- [ ] 時序/事件表優先考慮時間分區，讓舊資料的 VM bit 一次設定、永久成立。
- [ ] 不要用 VACUUM FULL 修 VM；普通 VACUUM 就能設 bit，且不阻塞讀寫。

延伸閱讀：[PostgreSQL Snapshot 與 xmin Horizon 深度解析：為什麼一個 idle in transaction 擋住全庫 VACUUM？](/postgresql-snapshot-xmin-horizon-deep-dive/) — all-visible bit 設不起來時，卡住的通常是最舊 snapshot 的 xmin horizon，本文拆它的來源與判讀 SQL。

延伸閱讀：[PostgreSQL B-tree 去重與 Index Bloat 深度解析](/postgresql-btree-deduplication-index-bloat-deep-dive/) — covering index 的 INCLUDE 欄位會讓 B-tree 不能去重，本文拆 posting list、bottom-up deletion 與 REINDEX CONCURRENTLY 的代價。

## 參考資料

- [PostgreSQL 文件：Routine Vacuuming（24.1.4 Updating the Visibility Map）](https://www.postgresql.org/docs/18/routine-vacuuming.html)
- [PostgreSQL 文件：Vacuuming 設定（autovacuum_vacuum_insert_threshold 等）](https://www.postgresql.org/docs/18/runtime-config-vacuum.html)
- [PostgreSQL 文件：pg_visibility](https://www.postgresql.org/docs/devel/pgvisibility.html)
- [PostgreSQL 19 Press Kit（查詢讀取時可標記 all-visible）](https://www.postgresql.org/about/press/presskit19/)
