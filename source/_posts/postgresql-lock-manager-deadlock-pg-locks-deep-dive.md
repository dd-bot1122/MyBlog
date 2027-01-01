---
photos:
    - "/images/og/postgresql-lock-manager-deadlock-pg-locks-deep-dive.png"
title: PostgreSQL Lock Manager 深度解析：為什麼一個 ALTER TABLE 讓全站查詢排隊、deadlock 又是誰被犧牲？
date: 2026-12-30 09:16:00
updated: 2027-01-01 09:16:00
tags: [PostgreSQL, Locking, Deadlock, Internals, Performance]
categories: [PostgreSQL, Internals]
keywords: PostgreSQL,lock manager,pg_locks,pg_blocking_pids,deadlock,deadlock_timeout,lock_timeout,ACCESS EXCLUSIVE,ALTER TABLE,FOR UPDATE,SKIP LOCKED,advisory lock,lock wait queue
description: "一個 ALTER TABLE 等不到鎖，後面的 SELECT 卻全部卡住——這不是 bug，是 lock queue 的公平性。本文拆 8 種 table lock mode、4 種 row lock、wait queue 的 soft block、deadlock 偵測與 pg_locks 判讀，附三 session 可重現實驗。"
lang: zh-tw
---

## 前言：一支 DDL，整張表停擺

線上事故裡有一幕很經典：有人在尖峰時段跑了一支看似無害的 `ALTER TABLE ... ADD COLUMN`，它自己卡住不動，接著監控上那張表的所有查詢——包括最單純的 `SELECT`——全部開始排隊，連線數一路往上衝。事後覆盤才發現，擋路的只是一個開了很久還沒 commit 的交易；而真正把「一支 DDL 等待」放大成「全站停擺」的，是 lock manager 的等待佇列（wait queue）設計。

站內的 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/) 把 lock wait 列為 wait event 排查的一類；[Snapshot 與 xmin Horizon 深度解析](/postgresql-snapshot-xmin-horizon-deep-dive/) 講了 idle in transaction 如何擋住 VACUUM。本文補上第三面：**鎖本身的機制**——誰跟誰衝突、佇列為什麼這樣排、deadlock 怎麼被偵測與犧牲誰、以及 `pg_locks` 該怎麼讀才不會誤判。

先講結論：

- **Table lock 有 8 種 mode，名字會騙人**：`ROW SHARE`、`ROW EXCLUSIVE` 都是 table-level lock，歷史命名而已。判斷衝突只看 conflict matrix，不看名字。
- **等待佇列是公平的，代價是 convoy**：一支等待中的 `ACCESS EXCLUSIVE` 會擋住後來所有與它衝突的請求，即使那些請求與目前的持有者完全相容。這是刻意的防飢餓設計，也是 DDL 事故的放大器。
- **Row lock 不進 lock table**：它寫在 tuple header 的 `xmax` 與 infomask bits 裡，所以鎖一百萬列不會爆 shared memory；`pg_locks` 裡看到的等待者等的是「交易」，不是「列」。
- **Deadlock 不是即時偵測**：backend 等超過 `deadlock_timeout`（預設 1 秒）才檢查 wait-for graph 有沒有環，有環就 abort 自己。犧牲者不是隨機抽的，是「誰的計時器先到、誰檢查、誰死」。

## 一、8 種 table lock mode：只看衝突表

每個 statement 都會先對碰到的表取 table-level lock，不需要你寫 `LOCK`。官方文件 Explicit Locking 章節列了 8 種 mode 與各自的衝突對象，整理成實務上夠用的版本：

| Mode | 典型來源 | 與誰衝突 |
|---|---|---|
| `ACCESS SHARE` | `SELECT` | 只有 `ACCESS EXCLUSIVE` |
| `ROW SHARE` | `SELECT ... FOR UPDATE/SHARE` 等 | `EXCLUSIVE`、`ACCESS EXCLUSIVE` |
| `ROW EXCLUSIVE` | `INSERT`/`UPDATE`/`DELETE`/`MERGE` | `SHARE` 以上（不含 `SHARE UPDATE EXCLUSIVE`） |
| `SHARE UPDATE EXCLUSIVE` | `VACUUM`（非 FULL）、`ANALYZE`、`CREATE INDEX CONCURRENTLY` | 自己與 `SHARE` 以上 |
| `SHARE` | `CREATE INDEX`（非 CONCURRENTLY） | `ROW EXCLUSIVE`、`SHARE UPDATE EXCLUSIVE`、`SHARE ROW EXCLUSIVE` 以上 |
| `SHARE ROW EXCLUSIVE` | `CREATE TRIGGER`、部分 `ALTER TABLE` | `ROW EXCLUSIVE` 以上，含自己 |
| `EXCLUSIVE` | `REFRESH MATERIALIZED VIEW CONCURRENTLY` | 除了 `ACCESS SHARE` 以外全部 |
| `ACCESS EXCLUSIVE` | `DROP`/`TRUNCATE`/`VACUUM FULL`/`CLUSTER`/`REINDEX`、多數 `ALTER TABLE`、`LOCK TABLE`（預設） | 全部，含 `SELECT` |

三個推論直接從表上讀出來：

1. **讀寫不互擋**：`ACCESS SHARE` 與 `ROW EXCLUSIVE` 不衝突，這是 MVCC 之外、lock 層級的並行基礎。能擋住純 `SELECT` 的只有 `ACCESS EXCLUSIVE` 一種。
2. **`SHARE UPDATE EXCLUSIVE` 與自己衝突**：所以同一張表同時只能跑一個 `VACUUM`/`ANALYZE`/`CREATE INDEX CONCURRENTLY`，但它們不擋一般讀寫。這也是 [Planner 統計資訊深度解析](/postgresql-planner-statistics-analyze-mcv-histogram-deep-dive/) 裡 `ANALYZE`「鎖很輕」的完整定義。
3. **`CREATE INDEX` 與 `CREATE INDEX CONCURRENTLY` 的差別就是 mode 差別**：前者 `SHARE` 擋寫入、後者 `SHARE UPDATE EXCLUSIVE` 不擋，代價是掃描兩次、不能在交易區塊內執行、失敗會留下 invalid index（見 [B-tree 去重與 Index Bloat 深度解析](/postgresql-btree-deduplication-index-bloat-deep-dive/) 的 REINDEX CONCURRENTLY 代價討論）。

鎖的持有期間是**整個交易**，不是 statement。`BEGIN; SELECT ...;` 之後 session 就一直握著 `ACCESS SHARE`，哪怕它 idle 在那裡什麼都不做——這正是開頭事故的擋路者，也是它同時釘住 xmin horizon 的原因（見 Snapshot 篇）。`LOCK TABLE` 明確取的鎖同樣到交易結束才釋放，沒有「提早 unlock」這種操作。

## 二、Wait queue 與 soft block：公平的代價

Lock manager 在 shared memory 裡維護每個 lock object 的持有者與等待佇列。請求進來時若與現有持有者不衝突、且佇列前方沒有與它衝突的等待者，就直接 granted；否則排進佇列尾端等待。

關鍵在第二個條件。假設順序是：

1. Session A：`BEGIN; SELECT` —— 持有 `ACCESS SHARE`，長時間不 commit。
2. Session B：`ALTER TABLE` —— 要 `ACCESS EXCLUSIVE`，與 A 衝突，進佇列等待。
3. Session C：新的 `SELECT` —— 要 `ACCESS SHARE`，與 A 相容，但與佇列前方的 B 衝突，**必須排在 B 後面**。

C 被一個「還沒拿到鎖的人」擋住，官方文件在 `pg_blocking_pids()` 的說明裡稱這種情況為 **soft block**。為什麼這樣設計？如果讓 C 插隊，源源不絕的 `SELECT` 可以讓 B 永遠等不到——佇列公平性是防 DDL 飢餓的機制。代價就是 convoy effect：一支等不到的 DDL 把後面所有流量變成排隊，連線池被等待中的 backend 佔滿，事故範圍從一張表擴散到整個應用。

防禦手段只有一個方向：**不要讓 DDL 無限期排隊**。

```sql
-- migration session 先設 lock_timeout，等不到就失敗重試，
-- 而不是站在佇列最前面擋住所有人
SET lock_timeout = '2s';
ALTER TABLE orders ADD COLUMN note text;
```

`lock_timeout` 到期會 abort 該 statement（SQLSTATE `55P03`），應用或 migration 工具重試即可。它與 `statement_timeout` 不同：後者限制 statement 總執行時間，會誤殺「拿到鎖之後跑很久」的合法操作；前者只限制「等鎖」的時間。DDL 兩者都該設，但 `lock_timeout` 是防 convoy 的那一個。注意 `lock_timeout` 也作用在 row lock 等待上，全域設太短會讓正常寫入尖峰變成錯誤風暴，正確做法是只在 migration / DDL session 設定。

## 三、Row lock：寫在 tuple header，不在 shared memory

Row-level lock 有 4 種 mode，兩個軸：shared/exclusive 與是否碰 key 欄位。

| Mode | 來源 | 與誰衝突 |
|---|---|---|
| `FOR KEY SHARE` | 外鍵檢查自動取 | `FOR UPDATE` |
| `FOR SHARE` | `SELECT ... FOR SHARE` | `FOR NO KEY UPDATE`、`FOR UPDATE` |
| `FOR NO KEY UPDATE` | `SELECT ... FOR NO KEY UPDATE`；`UPDATE` 未改 unique key 欄位時自動取 | `FOR SHARE`、`FOR NO KEY UPDATE`、`FOR UPDATE` |
| `FOR UPDATE` | `SELECT ... FOR UPDATE`、`DELETE`；`UPDATE` 改了 unique key 欄位時自動取 | 全部 4 種 |

中間兩種存在的理由是外鍵：子表插入時要確認父列存在，取 `FOR KEY SHARE`；父列被一般 `UPDATE`（沒改 key）時取 `FOR NO KEY UPDATE`，兩者不衝突，所以 FK 檢查不會擋住日常更新。只有真正改 key 或刪除父列才需要互斥。

機制層面有三點決定了它的行為邊界：

- **鎖的記錄在列本身**：tuple header 的 `xmax` 寫入鎖定者的 XID，infomask bits 標記鎖的種類；多個交易同時持有相容的 row lock 時，`xmax` 改放 MultiXact ID。所以鎖任意多列都不消耗 lock table，`max_locks_per_transaction` 管的是 table 等 object lock，不是 row lock。
- **等待者在 `pg_locks` 裡等的是交易**：因為列上只有 XID，等待者實際上是等那個交易結束，`pg_locks` 顯示為 `locktype = 'transactionid'` 的未 granted 請求。看到一堆 transactionid 等待不要去找「哪一列」，要找「哪個交易」。
- **讀取永遠不被 row lock 擋**：普通 `SELECT` 走 MVCC 看舊版本，只有另一個寫入者或明確的 `FOR UPDATE` 類請求會等。

`NOWAIT` 與 `SKIP LOCKED` 是 row lock 的兩個逃生口：前者等不到立刻報錯（`55P03`），後者跳過被鎖的列。`SKIP LOCKED` 讓一張表變成多 worker 安全領取的 job queue，但官方文件提醒它回傳的是不一致的檢視，只適合 queue 這類「領到哪筆做哪筆」的場景，不適合一般查詢。

一個常被忽略的放大器：**外鍵的 referencing 欄位沒有 index**。父列被刪除或改 key 時，PostgreSQL 要在子表找引用列並逐列取 `FOR KEY SHARE`；沒有 index 就是 seq scan 加大量 row lock，等待與 deadlock 機率一起上升。FK 欄位建 index 不只是查詢效能問題，也是鎖的範圍問題。

## 四、Deadlock：wait-for graph 與「誰檢查誰死」

Blocking 是排隊，deadlock 是環：A 等 B、B 等 A，誰都無法前進。PostgreSQL 不在開始等待的瞬間檢查（檢查成本高），而是每個等待中的 backend 在等滿 `deadlock_timeout`（預設 1 秒）後，檢查 wait-for graph 是否成環；發現環時，**執行檢查的那個交易 abort 自己**（SQLSTATE `40P01`），環上其他交易得以繼續。

由此可知三件事：

1. **犧牲者不是隨機的**，是計時器先到的那個。調小 `deadlock_timeout` 不會讓 deadlock 更快被「解決」多少，反而讓每個正常 lock wait 都付出檢查成本；它同時也是 `log_lock_waits` 的記錄門檻，排查期可暫時調小配合開 log。
2. **應用必須能重試整個交易**。Deadlock abort 的是整個交易不是單一 statement，重試邏輯要包在交易層級，且操作要 idempotent 或可安全重跑。
3. **預防靠一致的取鎖順序**。經典案例是兩支交易以相反順序 `UPDATE` 同兩列；修法是在所有路徑用相同順序取鎖，例如先 `SELECT ... ORDER BY id FOR UPDATE` 鎖定再更新。順序一致，環就不存在。

Deadlock 的完整現場（兩個交易各自持有什麼、在等什麼、執行中的 statement）會寫進 server log，排查時先看 log 的 `DETAIL`，再對照應用程式的取鎖路徑，比事後猜測有效。

## 五、Advisory lock：鎖一個數字，不是列

Advisory lock 是應用自訂的鎖，key 是 bigint 或兩個 int，語意完全由應用定義，常見用途是「同一個排程工作只跑一份」。兩種生命週期要分清：

- **Session-level**（`pg_advisory_lock`）：持有到明確 `pg_advisory_unlock` 或 session 結束，**rollback 不釋放**，而且可重入（同一 session 重複取會累計次數，要 unlock 相同次數）。危險點在連線池：session 被還回 pool 後鎖還在，下一個借到連線的人以為自己是乾淨的。
- **Transaction-level**（`pg_advisory_xact_lock`）：交易結束自動釋放，不可重入語意問題少得多。能用 xact 版就不要用 session 版。

`pg_try_advisory_lock` 是非阻塞版本，回傳 boolean，適合「搶不到就跳過」的排程互斥。Key 的命名空間是全 cluster 共用的，用 `hashtext('job-name')` 轉 key 要意識到 hash 碰撞會造成兩個不相干的工作互相擋路；重要工作用固定分配的 key 常數並記錄在案。

## 六、判讀工具：pg_locks 與 pg_blocking_pids

事故當下最需要的是一張「誰擋誰」的表。`pg_blocking_pids(pid)` 已正確處理 mode 衝突與 soft block（佇列前方等待者算擋路者），不要自己用 `pg_locks` self-join 猜：

```sql
-- 誰在等、被誰擋、等了多久
SELECT a.pid,
       a.wait_event_type,
       a.wait_event,
       pg_blocking_pids(a.pid) AS blocked_by,
       now() - a.query_start AS waiting_for,
       a.state,
       left(a.query, 80) AS query
FROM pg_stat_activity a
WHERE cardinality(pg_blocking_pids(a.pid)) > 0
ORDER BY a.query_start;

-- 未 granted 的鎖請求長什麼樣（relation / transactionid / advisory）
SELECT pid, locktype, relation::regclass AS relation,
       transactionid, mode, granted
FROM pg_locks
WHERE NOT granted;
```

判讀順序：先看 `blocked_by` 指向的 pid 是不是 idle in transaction（`state` 與 `xact_start`），那通常是根源；再看等待者裡有沒有一支 DDL 站在佇列最前面把後面全擋住（soft block 的受害者們 `blocked_by` 會指向那支 DDL）。處置選項由輕到重：等它自然結束、`pg_cancel_backend(pid)` 取消當前 statement（idle in transaction 沒有 statement 可取消，取消無效）、`pg_terminate_backend(pid)` 終止 session（會 rollback 其交易）。最後一個要確認那個交易可安全 rollback 再按。

另外兩個長期監控點：`log_lock_waits = on` 讓超過 `deadlock_timeout` 的等待進 log，事後可統計哪張表最常排隊；`pg_stat_database.deadlocks` 是每庫的 deadlock 累計數，突然上升代表新的取鎖路徑上線了。Lock table 本身也有上限：`max_locks_per_transaction`（預設 64）乘上連線數決定 shared memory 裡能追蹤的 object lock 數，分區表很多、單一交易碰大量分區時會撞到 `out of shared memory`，那是調這個參數（需重啟）的訊號，不是 row lock 的問題。

## 七、可重現實驗：三個 session 製造 convoy 與 deadlock

以下在測試庫用三個 psql session 依序操作；本文不附實測輸出，請以你環境的結果為準。

```sql
CREATE TABLE lock_demo (id int PRIMARY KEY, val int);
INSERT INTO lock_demo VALUES (1, 0), (2, 0);
```

**實驗 A（convoy）**：

```sql
-- Session 1：開交易讀一次，然後 idle 不 commit
BEGIN;
SELECT * FROM lock_demo;

-- Session 2：DDL 等待中（先設 lock_timeout 觀察它失敗而非排隊）
SET lock_timeout = '3s';
ALTER TABLE lock_demo ADD COLUMN note text;  -- 等 3 秒後 55P03

-- Session 2 重跑但不設 timeout，讓它站在佇列最前面
SET lock_timeout = '0';
ALTER TABLE lock_demo ADD COLUMN note text;  -- 卡住

-- Session 3：最單純的 SELECT 也卡住（soft block）
SELECT * FROM lock_demo;

-- Session 1：結束交易，佇列依序放行
COMMIT;
```

在 Session 3 卡住時，用第六節的查詢看 `blocked_by`：Session 3 指向 Session 2（等待者），Session 2 指向 Session 1（持有者）——這就是 soft block 的現場證據。

**實驗 B（deadlock）**：

```sql
-- Session 1
BEGIN;
UPDATE lock_demo SET val = val + 1 WHERE id = 1;

-- Session 2
BEGIN;
UPDATE lock_demo SET val = val + 1 WHERE id = 2;

-- Session 1（等 Session 2 的列）
UPDATE lock_demo SET val = val + 1 WHERE id = 2;

-- Session 2（等 Session 1 的列，環成立）
UPDATE lock_demo SET val = val + 1 WHERE id = 1;
-- 約 deadlock_timeout 後，其中一個 session 收到 40P01
```

注意兩支 `UPDATE` 都沒有寫任何顯式鎖——row lock 是寫入自動取的，deadlock 不需要 `LOCK` 指令參與。

## 八、實務檢查清單

- [ ] 所有 migration / DDL session 設短 `lock_timeout` 並重試，不要讓 DDL 站在佇列最前面擋流量。
- [ ] 事故當下先跑 `pg_blocking_pids` 查詢分清持有者、佇列最前面的等待者、soft block 受害者，不要自己 join `pg_locks` 猜衝突。
- [ ] 根源常是 idle in transaction：同時查它釘住的 horizon（見 [Snapshot 與 xmin Horizon 深度解析](/postgresql-snapshot-xmin-horizon-deep-dive/)），並評估 `idle_in_transaction_session_timeout` 分級設定。
- [ ] 多列更新在所有程式路徑用一致順序取鎖（`ORDER BY id FOR UPDATE`），交易層級要有 deadlock 重試。
- [ ] 外鍵 referencing 欄位建 index，避免父列異動時 seq scan 加大量 row lock。
- [ ] Job queue 用 `FOR UPDATE SKIP LOCKED`，不要用它做一般查詢；`NOWAIT` 用在「等不到就走」的路徑。
- [ ] Advisory lock 優先用 transaction-level；session-level 必須意識到 rollback 不釋放與連線池歸還問題。
- [ ] 開 `log_lock_waits` 並監控 `pg_stat_database.deadlocks`，把排隊熱點與新 deadlock 路徑變成可觀測訊號。
- [ ] 分區很多且出現 `out of shared memory` 時看 `max_locks_per_transaction`，不要誤診為 row lock 太多。

鎖的問題表面上是「誰擋誰」，本質上是三個設計取捨：佇列公平性換來 convoy 風險、row lock 寫進 tuple 換來無上限的列鎖、deadlock 延遲偵測換來平常等待的低成本。理解這三個取捨，`pg_locks` 就從一張看不懂的表變成事故現場的地圖。更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)；整體排查順序見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)。

## 參考資料

- [PostgreSQL 18 Documentation — Explicit Locking](https://www.postgresql.org/docs/18/explicit-locking.html)
- [PostgreSQL 18 Documentation — pg_locks](https://www.postgresql.org/docs/18/view-pg-locks.html)
- [PostgreSQL 18 Documentation — Lock Management（deadlock_timeout / max_locks_per_transaction）](https://www.postgresql.org/docs/18/runtime-config-locks.html)
- 原始碼：`src/backend/storage/lmgr/lock.c`（lock manager 與 wait queue）、`src/backend/storage/lmgr/deadlock.c`（wait-for graph 偵測）、`src/backend/access/heap/heapam.c`（tuple row lock）

延伸閱讀：另一種「一個 session 拖慢全庫」的等待——[PostgreSQL Subtransaction 深度解析：為什麼第 65 個 SAVEPOINT 讓全庫查詢一起變慢？](/postgresql-subtransaction-overflow-pg-subtrans-deep-dive/) 拆 SubtransSLRU 等待如何由單一交易的 subtransaction overflow 引發。
