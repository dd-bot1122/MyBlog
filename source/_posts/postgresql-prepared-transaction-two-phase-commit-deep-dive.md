---
photos:
    - "/images/og/postgresql-prepared-transaction-two-phase-commit-deep-dive.png"
title: PostgreSQL Prepared Transaction 深度解析：一筆被遺忘的 PREPARE TRANSACTION，如何凍住全庫 VACUUM？
date: 2027-01-02 09:16:00
tags: [PostgreSQL, MVCC, Vacuum, Internals, Performance]
categories: [PostgreSQL, Internals]
keywords: PostgreSQL,prepared transaction,two-phase commit,2PC,PREPARE TRANSACTION,COMMIT PREPARED,pg_prepared_xacts,max_prepared_transactions,pg_twophase,xmin horizon,VACUUM,XA
description: "Prepared transaction 沒有 session、沒有 pid，卻握著鎖、釘住 xmin horizon，連 crash 重啟都清不掉。本文拆兩階段提交的狀態落地機制、孤兒交易的判讀 SQL 與處置決策，附可重現實驗。"
lang: zh-tw
---

## 前言：VACUUM 有在跑，表卻一直膨脹，`pg_stat_activity` 裡什麼都沒有

有一類膨脹事故的排查會走到死巷：autovacuum 正常觸發、手動 `VACUUM` 也跑得完，但 dead tuple 就是回收不掉；`pg_stat_activity` 裡沒有長交易、沒有 idle in transaction，[Snapshot 篇](/postgresql-snapshot-xmin-horizon-deep-dive/)講的 horizon 釘子看起來一根都沒有。同時可能還有另一條線索：某張表的列鎖被握著不放，但 `pg_locks` 裡那筆鎖的 `pid` 是 `NULL`——握鎖的人不存在。

這通常是 **prepared transaction**：一筆跑完 `PREPARE TRANSACTION`、等外部協調者下第二階段指令的交易，而協調者再也沒回來。它是 horizon 四類釘子裡最隱形的一類，因為它沒有 session 可以查、沒有 process 可以殺，連伺服器重啟都清不掉。

先講結論：

- **Prepared transaction 是「已承諾、未決定」的交易**：第一階段把狀態完整寫到磁碟並保證之後能 commit，session 隨即脫離；第二階段由外部 transaction manager 用 `COMMIT PREPARED` / `ROLLBACK PREPARED` 收尾。PostgreSQL 只提供參與者那一半，協調者不在資料庫裡。
- **它同時釘住三件事**：xmin horizon（全庫 VACUUM 回收邊界）、它取得的所有鎖（列鎖與 table lock）、以及自己的 XID 年齡（極端情況下走向 wraparound 停機保護）。代價與 idle in transaction 相同，但可見性低得多。
- **預設是關閉的**：`max_prepared_transactions` 預設 `0`，改值需重啟。沒在用兩階段提交的 cluster 保持 `0`，這類事故就不可能發生；會出事的都是「某個框架或中介層開了、但沒人記得」。
- **處置不能反射式 rollback**：協調者可能已在其他參與者（另一座資料庫、訊息佇列）commit。先查協調者紀錄再決定，`gid` 往往編碼了全域交易資訊。

## 一、兩階段提交解決什麼、誰會打開它

兩階段提交（two-phase commit, 2PC）要解的是跨資源的原子性：一筆業務交易同時改 PostgreSQL 與另一個系統，要嘛全 commit、要嘛全 rollback。協調者在第一階段問所有參與者「準備好沒」；每個參與者把工作持久化並承諾「之後叫我 commit 我一定成功」，投下贊成票；第二階段協調者依全體投票下令 commit 或 rollback。

在 PostgreSQL 這邊，第一階段就是 `PREPARE TRANSACTION 'gid'`，第二階段是 `COMMIT PREPARED 'gid'` 或 `ROLLBACK PREPARED 'gid'`。官方文件明說這不是給應用程式或互動 session 用的，而是給外部 transaction manager（例如實作 X/Open XA 的 Java 應用伺服器與其連線池）用的。實務上會打開它的來源包括：

| 來源 | 形狀 |
|---|---|
| XA transaction manager | Java EE / Spring JTA、Atomikos、Narayana 等，跨資料庫與 JMS |
| 分散式 PostgreSQL 層 | 以 prepared transaction 做跨節點原子提交的 sharding 方案 |
| 邏輯複寫 `two_phase` | PG15+ `CREATE SUBSCRIPTION ... WITH (two_phase = on)`，prepared 交易在 PREPARE 時就送到 subscriber 以兩階段形式重播 |
| 手工或腳本誤用 | 有人把 `PREPARE TRANSACTION` 當成「先存起來」的存檔點——文件警告的正是這種 |

最後一列的邏輯複寫值得注意：`two_phase` 預設關閉，此時 prepared 交易要等到 `COMMIT PREPARED` 才送出，CDC 看到的延遲等於 prepared 狀態停留的時間；打開後 subscriber 端也會建立 prepared 交易，publisher 的孤兒會在 subscriber 再長一個孤兒。細節見 [Replication Slot 篇](/postgresql-replication-slot-wal-retention-deep-dive/)的保留機制脈絡。

參數面三個要點（`max_prepared_transactions`，postmaster context，改值需重啟）：

- 預設 `0` = 功能停用，此時 `PREPARE TRANSACTION` 直接報錯，孤兒不可能產生。
- 要用就建議至少設到 `max_connections`：每個 session 都可能有一筆 pending，prepare 時撞到上限會讓該交易變成 rollback——正是協調者存在要避免的結果。
- **Standby 必須設得不小於 primary**，否則 standby 無法接受查詢（recovery 需要相同的 shared memory 來重播 PREPARE 紀錄）。調整順序是先 standby、後 primary；primary 先調高會讓正在跑的 hot standby 暫停 recovery 直到重啟跟上。

## 二、PREPARE 的那一刻：狀態落地，session 脫離

`PREPARE TRANSACTION` 執行時，核心把這筆交易「凍結」成一份可獨立存活的狀態（`src/backend/access/transam/twophase.c`）：

1. **狀態寫入 WAL 與 `pg_twophase` 目錄**：交易持有的鎖清單、subtransaction、cache invalidation 訊息等被序列化成 state file（檔名即 XID），並寫一筆 prepare WAL 紀錄。Crash 後 recovery 會把這些狀態讀回來——log 裡的 `recovering prepared transaction ... from shared memory` 就是它。
2. **佔用一個 dummy PGPROC 槽位**：prepared 交易在 shared memory 的 ProcArray 裡保留一個沒有 backend 的條目，數量上限就是 `max_prepared_transactions`。這是它能繼續釘住 horizon、繼續握鎖的機制原因：對 snapshot 掃描與 lock manager 而言，它就是一筆「還在跑」的交易，只是背後沒有 process。
3. **Session 立刻自由**：從發出指令的 session 看，`PREPARE TRANSACTION` 像 `ROLLBACK`——交易結束、效果不可見（commit prepared 後才會重新可見）。`gid` 是任意字串（小於 200 bytes、同時存在的 prepared 交易間不可重複），是之後找回它的唯一把手。

幾個限制也來自「狀態必須能脫離 session」這個前提：碰過 temporary table、建了 `WITH HOLD` cursor、或執行過 `LISTEN` / `UNLISTEN` / `NOTIFY` 的交易不能 prepare；`SET`（非 `LOCAL`）改的參數在 prepare 後仍留在 session，不受之後 commit/rollback prepared 影響。

## 三、三重代價：為什麼一筆孤兒凍住全庫

**代價一：xmin horizon 被釘在它的 XID。** Prepared 交易的 XID 視為進行中，全庫最舊 horizon 不會越過它；它之後產生的 dead tuple（不論哪張表）都不能回收，autovacuum 跑再勤也只是空轉。這與 [Snapshot 篇](/postgresql-snapshot-xmin-horizon-deep-dive/)的 idle in transaction 是同一條邊界，差別只在你查 `pg_stat_activity` 找不到它。放著不管，`age(transaction)` 隨全庫交易量成長，極端情況下觸發 [XID Wraparound 篇](/postgresql-xid-wraparound-freeze-deep-dive/)講的停機保護——文件把這句警告直接寫在 `PREPARE TRANSACTION` 頁面上。

**代價二：鎖握著不放，且沒有 pid。** 它取得的列鎖與 table lock 全部保留。其他 session 更新同一列會等、對同一張表下 DDL 會排隊，`pg_locks` 裡這些鎖的 `pid` 是 `NULL`，`pg_blocking_pids()` 也給不出可殺的對象——[Lock Manager 篇](/postgresql-lock-manager-deadlock-pg-locks-deep-dive/)的等待佇列照常運作，只是隊首是一個不存在的人。常見的 timeout 防線全部失效：`idle_in_transaction_session_timeout` 管的是 session，它沒有 session；`pg_terminate_backend()` 沒有 pid 可殺；重啟伺服器它會被 recovery 讀回來。

**代價三：決定權不在你手上。** 一旦投了贊成票，參與者就放棄了單方面 abort 的權利。協調者可能已經在其他參與者 commit、可能還沒決定、也可能永遠消失。DBA 看到的只是一筆停滯的 prepared 交易，無法從資料庫內部判斷正確的收尾方向——這是 2PC 的本質取捨，不是 PostgreSQL 的缺陷。

## 四、怎麼確認是它：三個觀測點

```sql
-- 1. 功能有沒有開（0 = 不可能是它，回去查長交易與 slot）
SHOW max_prepared_transactions;

-- 2. 孤兒清單：prepared 超過幾秒就可疑，超過一小時幾乎確定是孤兒
SELECT gid, database, owner, prepared,
       now() - prepared AS prepared_for,
       transaction AS xid, age(transaction) AS xid_age
FROM pg_prepared_xacts
ORDER BY prepared;

-- 3. 它握的鎖：pid IS NULL 是簽名
SELECT locktype, relation::regclass, mode, granted
FROM pg_locks
WHERE pid IS NULL;
```

判讀順序：先確認功能開著，再看 `pg_prepared_xacts`（cluster-wide，所有 database 都看得到）有沒有老條目，最後用 `pid IS NULL` 的鎖確認影響範圍。把它的 `age(transaction)` 與 `pg_stat_activity` 的 `age(backend_xmin)`、`pg_replication_slots` 的 `age(xmin)` 放在一起比，誰最老誰就是 horizon 的釘子——不要只查其中一處就下結論。

## 五、可重現實驗：十分鐘看懂三重代價

前提：測試實例設 `max_prepared_transactions = 10` 並重啟。以下不附實測輸出，數字以你的環境為準：

```sql
CREATE TABLE twopc_demo (id int PRIMARY KEY, note text);
INSERT INTO twopc_demo VALUES (1, 'before'), (2, 'churn');

-- Session A：改一列後 prepare，然後離開（或直接關閉連線）
BEGIN;
UPDATE twopc_demo SET note = 'prepared' WHERE id = 1;
PREPARE TRANSACTION 'demo-orphan-1';
-- 此刻 A 已無交易；但列鎖與 horizon 都還在

-- Session B：看得到舊值；更新同一列會等（先設 lock_timeout 避免卡死）
SET lock_timeout = '2s';
SELECT * FROM twopc_demo WHERE id = 1;          -- 仍是 'before'
UPDATE twopc_demo SET note = 'b' WHERE id = 1;  -- 等待後逾時
SELECT gid, age(transaction) FROM pg_prepared_xacts;
SELECT locktype, mode FROM pg_locks WHERE pid IS NULL;

-- 在沒被鎖的列製造 dead tuple 後 vacuum：回收邊界被 prepared 的 XID 擋住
UPDATE twopc_demo SET note = 'x' WHERE id = 2;
UPDATE twopc_demo SET note = 'y' WHERE id = 2;
VACUUM (VERBOSE) twopc_demo;  -- 觀察 oldest xmin 與 not removed 的敘述

-- 收尾：二選一，之後鎖與 horizon 同時釋放
ROLLBACK PREPARED 'demo-orphan-1';
-- 或 COMMIT PREPARED 'demo-orphan-1';  -- 'prepared' 會在此刻才可見
```

值得親手驗證的兩個點：prepare 後關閉 Session A 的連線、甚至重啟伺服器，`pg_prepared_xacts` 裡的條目都還在；`COMMIT PREPARED` 後 B 立刻看到新值，證明「效果在 prepare 時凍結、在 commit prepared 時才發布」。

## 六、處置決策：先找協調者，再下指令

1. **先查協調者紀錄，不要先 rollback。** 從 `gid` 格式（XA 的 gid 通常編碼 format ID、全域交易 ID、branch qualifier）與 `owner`、`prepared` 時間，找回是哪個應用/框架開的、它當時在跟誰做跨資源交易。協調者 log 說已 commit 就 `COMMIT PREPARED`，說已 abort 或從未決定才 `ROLLBACK PREPARED`。查不到紀錄時，把它當業務決策處理：錯誤 rollback 會讓跨系統交易少一半且無任何警報。
2. **指令的執行條件**：必須連到 `pg_prepared_xacts.database` 指的那個 database（在別的 database 執行會得到 `prepared transaction belongs to another database`），身分要是原 owner 或 superuser，且不能在 transaction block 內執行。
3. **不要用重啟或殺連線當解法**：兩者都清不掉它，只會浪費事故時間。唯一的出口就是第二階段指令。
4. **事後關門**：確認沒有合法用途後，把 `max_prepared_transactions` 調回 `0`（需重啟、standby 同步調整）；還要用 2PC 的話，給 `pg_prepared_xacts` 加監控告警——`prepared` 超過協調者正常收尾時間（通常是秒級）就通知，不要等膨脹事故才發現。

## 七、實務檢查清單

- [ ] 盤點每個 cluster 的 `max_prepared_transactions`：非 0 的要能說出是哪個協調者在用，說不出的排程調回 0。
- [ ] 監控 `pg_prepared_xacts` 的最老 `prepared` 年齡；健康狀態下它應該幾乎永遠是空的，出現條目且停留超過秒級就告警。
- [ ] 膨脹或鎖等待排查時，horizon 釘子四處一起查：`pg_stat_activity.backend_xmin`、`pg_prepared_xacts`、`pg_replication_slots`、standby feedback。
- [ ] `pg_locks` 出現 `pid IS NULL` 的鎖，就是 prepared 交易在握鎖；不要找 pid 殺，找協調者。
- [ ] 調整 `max_prepared_transactions` 時 standby 先行、primary 後行，且兩邊都不小於 primary 的需求；要用就至少 `max_connections`。
- [ ] 邏輯複寫開 `two_phase` 前，先確認 publisher 與 subscriber 兩邊都有 prepared 交易的監控與收尾流程。
- [ ] 處置孤兒前先查協調者紀錄決定 commit/rollback 方向，並記錄決策依據；不要寫自動 rollback 的排程。

Prepared transaction 是 PostgreSQL 少數「預設關閉、文件明說不要亂用」的功能，這個姿態本身就是設計訊息：兩階段提交用可用性換跨資源原子性，參與者承諾之後只能等待。理解它佔著 dummy PGPROC、狀態落地 `pg_twophase` 的機制後，`pid IS NULL` 的鎖與查不到人的 horizon 就不再是靈異現象，而是一筆等不到協調者的承諾。更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)。

## 參考資料

- [PostgreSQL 18 Documentation — PREPARE TRANSACTION](https://www.postgresql.org/docs/18/sql-prepare-transaction.html)
- [PostgreSQL 18 Documentation — COMMIT PREPARED](https://www.postgresql.org/docs/18/sql-commit-prepared.html)
- [PostgreSQL 18 Documentation — pg_prepared_xacts](https://www.postgresql.org/docs/18/view-pg-prepared-xacts.html)
- [PostgreSQL 18 Documentation — CREATE SUBSCRIPTION（two_phase）](https://www.postgresql.org/docs/18/sql-createsubscription.html)
- 原始碼：`src/backend/access/transam/twophase.c`（prepared 狀態的序列化與 dummy PGPROC）、`src/backend/access/transam/twophase_rmgr.c`（prepare/commit/rollback 的 WAL 重播）、`src/include/access/twophase.h`（`GlobalTransactionData`）
