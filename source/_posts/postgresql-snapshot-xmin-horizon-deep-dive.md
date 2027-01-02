---
photos:
    - "/images/og/postgresql-snapshot-xmin-horizon-deep-dive.png"
title: PostgreSQL Snapshot 與 xmin Horizon 深度解析：為什麼一個 idle in transaction 擋住全庫 VACUUM？
date: 2026-12-27 09:16:00
updated: 2027-01-02 09:16:00
tags: [PostgreSQL, MVCC, Vacuum, Internals, Performance]
categories: [PostgreSQL, Internals]
keywords: PostgreSQL,snapshot,xmin horizon,backend_xmin,backend_xid,ProcArray,GetSnapshotData,pg_current_snapshot,idle in transaction,MVCC,VACUUM,dead tuple
description: "Snapshot 不是資料副本，而是 xmin/xmax/xip 三元組；全庫最舊的 backend_xmin 決定 VACUUM 能回收到哪。本文拆 ProcArray、horizon 四類釘子與判讀 SQL，附雙 session 可重現實驗。"
lang: zh-tw
---

## 前言：什麼都沒做，卻讓整庫膨脹

PostgreSQL 事故裡有一類很反直覺：autovacuum 明明有跑、參數也沒調錯，表卻持續膨脹，`n_dead_tup` 只增不減，index only scan 的 Heap Fetches 也降不下來。最後查到元兇，往往是一個開了幾小時、什麼查詢都沒在跑的 session——`state = 'idle in transaction'`。

它沒鎖任何熱門列、沒吃 CPU、甚至沒寫過資料。為什麼它能擋住全庫的清理？答案是 **xmin horizon**：每個 backend 都公開宣告「我最舊可能還需要看到哪個 XID」，而 VACUUM 只能回收比全庫最舊宣告還舊的 dead tuple。一個舊 snapshot，等於替整個 cluster 按下了清理的暫停鍵。

XID 本身的環形比較與 freeze 見 [PostgreSQL XID Wraparound 深度解析](/postgresql-xid-wraparound-freeze-deep-dive/)；horizon 擋住 Visibility Map 設定 bit 的後果見 [Visibility Map 與 Heap Fetches 深度解析](/postgresql-visibility-map-index-only-scan-heap-fetches/)；另一類會釘住 horizon 的 replication slot 見 [PostgreSQL Replication Slot 深度解析](/postgresql-replication-slot-wal-retention-deep-dive/)；整體排查流程見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)。更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)。

先講結論，後面再證明：

- Snapshot 不是資料副本，也不是時間戳。它是三個數字：`xmin`、`xmax`、`xip` 列表——「拍攝瞬間，哪些交易已結束、哪些還在跑」的名單。可見性判斷就是拿 tuple header 的 `xmin`/`xmax` 對這份名單查表。
- Horizon 是全 cluster 一個數字，不是 per-table、per-database。它取所有 backend 的 `backend_xmin`、prepared transaction、replication slot 的 `xmin`/`catalog_xmin`、hot standby feedback 的最小值。任何一處釘住，全部表一起陪葬。
- `BEGIN` 本身不釘 horizon；**第一句真正取 snapshot 的語句**才釘。Read Committed 每句換新 snapshot，Repeatable Read 整個交易共用第一句的 snapshot——所以同樣 idle，後者的釘子只會越來越舊，前者至少在下一句查詢時會更新。

## 一、Snapshot 三元組：xmin / xmax / xip

每個 MVCC snapshot（`SnapshotData`，定義在 `src/include/utils/snapshot.h`）核心欄位有三個：

| 欄位 | 意義 |
|---|---|
| `xmin` | 拍攝瞬間仍在跑的最舊 XID；小於它的 XID 全部已結束（commit 或 abort，有定論） |
| `xmax` | 拍攝瞬間下一個尚未分配的 XID；大於等於它的交易在 snapshot 眼中「還沒開始」 |
| `xip[]` | 落在 `[xmin, xmax)` 區間內、拍攝瞬間正在跑的 XID 列表 |

注意這裡的 `xmin`/`xmax` 與 tuple header 裡同名的欄位是兩回事：tuple 的 `xmin` 是「誰插入了我」、 `xmax` 是「誰刪除了我」；snapshot 的 `xmin`/`xmax` 是「這一刻的世界邊界」。名字撞在一起，是 PostgreSQL 內核閱讀的第一道門檻。

可見性規則因此是純機械查表（實作在 `src/backend/access/heap/heapam_visibility.c`）：一個 tuple 版本可見，當且僅當插入它的交易在 snapshot 眼中已 commit（`xmin < snapshot.xmin`，或落在區間內但不在 `xip` 裡、且 `pg_xact` 記錄為 committed），而且刪除它的交易在 snapshot 眼中尚未 commit（`xmax` 為 0、已 abort、或還在跑／尚未開始）。Hint bits 只是把查 `pg_xact` 的結果快取回 tuple header，避免每次重查，不改變規則本身。

你可以直接把自己的 snapshot 印出來（PostgreSQL 13+ 有 `pg_snapshot_*` 存取函數，回傳帶 epoch 的 `xid8`，避免 32 位元繞回後比較失真）：

```sql
SELECT pg_current_snapshot();
-- 格式 xmin:xmax:xip_list，例如（示意，非實測）:
--  812345:812360:812345,812352

SELECT pg_snapshot_xmin(pg_current_snapshot()) AS oldest_running,
       pg_snapshot_xmax(pg_current_snapshot()) AS next_unassigned,
       pg_snapshot_xip(pg_current_snapshot())  AS in_progress;
```

讀法：`812345` 以下的交易全部有定論；`812360` 以上尚未開始、寫什麼都看不到；中間的 `812345`、`812352` 拍攝時還在跑，它們的寫入對這個 snapshot 不存在——即使它們下一毫秒就 commit。Snapshot 是名單，不是即時狀態，這正是 MVCC「讀不擋寫、寫不擋讀」的代價與來源。

## 二、Snapshot 怎麼拍：ProcArray 掃描

名單從哪來？Shared memory 裡有一張全域表 **ProcArray**（`src/backend/storage/ipc/procarray.c`）：每個 backend 一個 `PGPROC`/`PGXACT` 槽位，登記自己的 `xid`（若已分配）、`xmin`（自己最舊 snapshot 的邊界）與 subtransaction 資訊。拍 snapshot 的 `GetSnapshotData()` 在 `ProcArrayLock` 共享模式下掃過所有槽位，收集正在跑的 XID、算出 `xmin`/`xmax`/`xip`，同時把自己的 `xmin` 寫回槽位公開宣告。

兩個推論值得記住：

- **拍 snapshot 的成本隨連線數成長。** 每句查詢都要掃 ProcArray；連線數上千時，這把 LWLock 與掃描本身會變成競爭點（效能 playbook 裡 `LWLock:ProcArray` 等待事件就是它）。這是 connection pooler 存在的內核層理由之一，不只是省記憶體。PostgreSQL 14 起對這條路徑做過可擴展性改進，但「snapshot 不是免費的」這個量級關係沒有消失。
- **Subtransaction 會讓名單變貴。** `xip` 同時要帶 sub-XID；當進行中的 subtransaction 太多、snapshot 的 subxip 溢出時，可見性判斷要退回去查 `pg_subtrans`，每列多付一次查詢成本。大量使用 savepoint／巢狀交易的系統，慢的可能不是鎖，而是 snapshot 名單裝不下。

另外，XID 是**懶分配**的：唯讀交易在真正需要之前只有 virtual XID（backend id + local transaction id），不消耗全域 XID。`pg_stat_activity` 因此有兩個容易混淆的欄位：

| 欄位 | 意義 |
|---|---|
| `backend_xid` | 這個 backend 目前頂層交易的 XID；唯讀且尚未分配時為 NULL |
| `backend_xmin` | 這個 backend 的 xmin horizon：它最舊的 snapshot 還需要看到的下限 |

一個唯讀報表 session 可以 `backend_xid` 為 NULL、卻握著很舊的 `backend_xmin`——它沒寫過任何東西，但它「還想看舊世界」這件事本身就足以擋住清理。判讀時看的是後者。

## 三、Horizon：全庫一個數字，四類釘子

VACUUM 判斷一個 dead tuple 能不能物理回收，問的不是「它死了多久」，而是「**還有沒有任何 snapshot 可能需要看到它**」。刪除它的交易 XID 若比 horizon 還新，就存在一個 snapshot 在刪除 commit 之前拍攝、理論上還能看到這個版本——回收它就是把還在讀的資料抽走。所以 horizon 是清理的硬邊界，`ComputeXidHorizons()` 每輪彙總四類來源取最小值：

1. **所有 backend 的 `backend_xmin`**：長查詢、idle in transaction、Repeatable Read 報表交易。最常見的一類。
2. **Prepared transaction**（`pg_prepared_xacts`）：兩階段提交第一階段完成、等第二階段的孤兒交易。它沒有 session 可以殺，只能 `COMMIT PREPARED` / `ROLLBACK PREPARED` 處置。
3. **Replication slot 的 `xmin` / `catalog_xmin`**：logical slot 為了能解碼舊 catalog 與 tuple，把 horizon 釘在它還沒消費到的位置（細節見 replication slot 文）。
4. **Hot standby feedback**：standby 把自己最舊的 snapshot 回報給 primary，primary 的 VACUUM 因此保留 standby 還在讀的版本；walsender 的 `backend_xmin` 在 `pg_stat_replication` 裡看。

Horizon 被釘住的連鎖反應不止 dead tuple 回收不了：page pruning 同樣受它限制、Visibility Map 的 all-visible bit 設不起來（Heap Fetches 不降）、freeze 推進不了（`age(datfrozenxid)` 只漲不跌，往 wraparound 方向走）。三個看似無關的症狀，經常是同一個釘子。

還有一個歷史註腳：PostgreSQL 曾有 `old_snapshot_threshold`，允許 VACUUM 回收太舊 snapshot 保護的 tuple、讓舊 snapshot 之後讀到該頁時報 `snapshot too old`。該機制已在 PostgreSQL 17 移除，不要再把它寫進調校方案——現在的答案只有「結束那個交易」或「一開始就別讓它活那麼久」。

## 四、隔離級別決定釘子怎麼老化

Snapshot 何時拍、何時換，由隔離級別決定（官方文件 Transaction Isolation 章節）：

- **Read Committed**（預設）：每句語句拍新 snapshot。交易 idle 時握著的是上一句的邊界；下一句查詢會換新 snapshot，`backend_xmin` 隨之更新。所以 RC 的 idle in transaction 釘子是「停在最後一句查詢的時刻」，會老，但只要它繼續跑查詢就會鬆動。
- **Repeatable Read / Serializable**：第一句非交易控制語句拍的 snapshot 用到交易結束。報表交易跑三小時，horizon 就被釘在三小時前——這是正確性要求，不是 bug：它承諾整份報表看到同一個世界。

推論：`BEGIN;` 之後還沒跑任何語句的 session 不釘 horizon（還沒拍 snapshot、`backend_xmin` 為 NULL）；第一句 `SELECT` 一跑，釘子就落下了。連線池把交易開著等應用層慢慢組裝查詢，是最常見的釘子製造方式。

## 五、可重現實驗：雙 session 看釘子落下與鬆開

在測試 cluster 開兩個 session（不要在生產環境做 `VACUUM` 觀察以外的破壞性操作；本實驗只讀統計與建一張小表）：

```sql
-- Session A（觀察者）
CREATE TABLE horizon_demo (id int PRIMARY KEY, payload text);
INSERT INTO horizon_demo SELECT g, md5(g::text) FROM generate_series(1, 10000) AS g;

-- Session B（釘子製造者）
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT count(*) FROM horizon_demo;   -- 這一句拍下 snapshot，釘子落下
-- 之後什麼都不做，保持 idle in transaction
```

回到 Session A 製造 dead tuple 並觀察：

```sql
-- Session A
UPDATE horizon_demo SET payload = payload || 'x';
SELECT pid, state, backend_xid, backend_xmin, age(backend_xmin) AS xmin_age,
       now() - xact_start AS xact_age
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL AND pid <> pg_backend_pid()
ORDER BY age(backend_xmin) DESC;

VACUUM (VERBOSE) horizon_demo;
-- 預期形狀：VERBOSE 輸出出現 "removed ... row versions" 偏低，
-- 且有 row versions "not yet removable" / dead but not removable 的描述，
-- 因為 B 的 snapshot 還可能看到 UPDATE 前的版本。
```

然後在 Session B 執行 `COMMIT;`（或 `ROLLBACK;`），回 Session A 再跑一次 `VACUUM (VERBOSE) horizon_demo;`：預期 `not yet removable` 歸零、dead tuple 被回收。兩次 VERBOSE 輸出的差，就是 horizon 釘子的直接證據。本文不附實測數字——`age(backend_xmin)` 的大小取決於你 cluster 的交易速率，請用自己的環境跑，形狀對了就成立。

生產環境找釘子的判讀查詢，把四類來源一次攤開（需要 `pg_monitor` 權限才看得到別人的 session 細節）：

```sql
SELECT pid, datname, usename, application_name, state,
       backend_xid, backend_xmin,
       age(backend_xmin) AS xmin_age,
       now() - xact_start AS xact_age,
       left(query, 60) AS last_query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY age(backend_xmin) DESC
LIMIT 10;

SELECT transaction, gid, prepared, owner, database
FROM pg_prepared_xacts ORDER BY prepared;

SELECT slot_name, slot_type, active, xmin, catalog_xmin,
       age(xmin) AS xmin_age, age(catalog_xmin) AS catalog_xmin_age
FROM pg_replication_slots
WHERE xmin IS NOT NULL OR catalog_xmin IS NOT NULL;
```

判讀順序：先看 `age(backend_xmin)` 最大者是誰、`state` 是 `active`（真長查詢）還是 `idle in transaction`（忘了關的交易）；再看 prepared 與 slot 有沒有更舊的。`xact_age` 是牆鐘時間、`xmin_age` 是交易計數——膨脹速度由後者決定：同樣 idle 一小時，忙碌 cluster 的釘子代價遠高於閒置 cluster。

## 六、處置與預防：代價講清楚

- **結束交易是最直接的解法，但要分清是誰。** idle in transaction 通常可以安全 rollback（它沒在做事）；正在跑的長報表要先確認業務窗口。`pg_terminate_backend(pid)` 是最後手段，連線池後面的 session 被殺，應用層要能重連。
- **`idle_in_transaction_session_timeout`**（預設 0 = 停用）給 idle 交易設上限，超時自動終止 session。它防的是「忘了關」，不防「真的在跑很久」；設定前先盤點合法的長交易（報表、ETL、邏輯複寫的初始同步），用 per-role / per-database 設定分級，不要全域一刀切。PostgreSQL 17+ 另有 `transaction_timeout` 管整個交易時長，兩者管的是不同形狀的長。
- **報表與 OLTP 分家。** 長 snapshot 本身合法，問題是它與高頻更新的表同住一個 cluster。把報表放到 replica 時注意 hot standby feedback 會把釘子傳回 primary——要嘛接受 primary 保留舊版本，要嘛關 feedback 讓 standby 查詢可能被 recovery 衝突取消，這是取捨不是設定錯誤。
- **不要用加大 autovacuum 參數對抗釘子。** Horizon 沒鬆開之前，autovacuum 跑再勤也回收不了邊界內的 dead tuple，只會多燒 I/O。先拔釘子，再談 `autovacuum_vacuum_scale_factor` 之類的節奏參數。

## 七、實務檢查清單

- [ ] 表膨脹或 Heap Fetches 不降時，先查 horizon 四類釘子（`pg_stat_activity.backend_xmin`、`pg_prepared_xacts`、`pg_replication_slots`、standby feedback），再懷疑 autovacuum 參數。
- [ ] 判讀用 `age(backend_xmin)` 排序、不用只看 `xact_start`：代價由交易計數決定，不由牆鐘決定。
- [ ] 分清 `backend_xid` 與 `backend_xmin`：唯讀 session 沒有前者，照樣能用後者釘住全庫。
- [ ] Repeatable Read 報表交易預期會釘 horizon；上線前先估它跑多久、期間目標表產生多少 dead tuple。
- [ ] 設定 `idle_in_transaction_session_timeout` 前盤點合法長交易，按 role/database 分級，不要全域一刀切。
- [ ] 不要再規劃 `old_snapshot_threshold`（PostgreSQL 17 已移除）；舊 snapshot 的處置只有結束交易或預防。
- [ ] 連線數上千且出現 `LWLock:ProcArray` 等待時，先上 pooler 降連線數，snapshot 掃描成本隨連線數成長。

## 參考資料

- [PostgreSQL 文件：Transaction Isolation](https://www.postgresql.org/docs/18/transaction-iso.html)
- [PostgreSQL 文件：Monitoring Database Activity（pg_stat_activity）](https://www.postgresql.org/docs/18/monitoring-stats.html)
- 原始碼：`src/backend/storage/ipc/procarray.c`（`GetSnapshotData()` / `ComputeXidHorizons()`）、`src/include/utils/snapshot.h`（`SnapshotData`）、`src/backend/access/heap/heapam_visibility.c`（可見性判斷）

延伸閱讀：idle in transaction 除了釘住 horizon，也握著 table lock 不放——[Lock Manager 深度解析：wait queue、soft block 與 deadlock](/postgresql-lock-manager-deadlock-pg-locks-deep-dive/) 拆一支等待中的 ALTER TABLE 如何讓後面的 SELECT 全部排隊。

延伸閱讀：snapshot 名單之外的 XID 怎麼查——[PostgreSQL Subtransaction 深度解析：為什麼第 65 個 SAVEPOINT 讓全庫查詢一起變慢？](/postgresql-subtransaction-overflow-pg-subtrans-deep-dive/) 拆 64 格 subxid 公告陣列 overflow 後，其他 session 如何被迫查 pg_subtrans。

延伸閱讀：horizon 四類釘子裡最隱形的一類是沒有 session 的 prepared transaction——[PostgreSQL Prepared Transaction 深度解析：一筆被遺忘的 PREPARE TRANSACTION，如何凍住全庫 VACUUM？](/postgresql-prepared-transaction-two-phase-commit-deep-dive/) 拆它如何靠 dummy PGPROC 釘住 horizon、握鎖且重啟清不掉。
