---
photos:
    - "/images/og/postgresql-xid-wraparound-freeze-deep-dive.png"
title: PostgreSQL XID Wraparound 深度解析：為什麼 VACUUM 要 freeze、age(datfrozenxid) 該怎麼看
date: 2026-12-23 09:16:00
updated: 2027-01-02 09:16:00
tags: [PostgreSQL, Vacuum, MVCC, XID, Autovacuum]
categories: [PostgreSQL, Vacuum]
keywords: PostgreSQL,XID wraparound,transaction ID,freeze,relfrozenxid,datfrozenxid,autovacuum_freeze_max_age,vacuum_freeze_min_age,aggressive vacuum,anti-wraparound,multixact
description: "XID 只有 32 位元，比較是環形的：不 freeze，20 億個交易後舊資料會「變成未來」而消失。本文拆 freeze 機制、四個年齡門檻與 age() 監控判讀，附可重現 SQL。"
lang: zh-tw
hreflang:
    zh-TW: /postgresql-xid-wraparound-freeze-deep-dive/
    en: /postgresql-xid-wraparound-freeze-deep-dive-en/
---

## 前言：資料還在，但你看不到了

PostgreSQL 有一個聽起來像都市傳說、但官方文件白紙黑字寫著的失敗模式：**transaction ID wraparound**。官方文件的原話是 catastrophic data loss——然後補一句更冷的：資料其實還在，只是你拿不到。

它不是磁碟壞掉，也不是 bug，而是 MVCC 設計的數學後果。每個 row version 都帶著插入它的交易編號 `xmin`；判斷一列「看不看得到」，本質上是拿 `xmin` 跟目前交易的 XID 比大小。而 XID 只有 32 位元，比較用的是 modulo-2^32 環形算術。理解這件事，你就會理解為什麼 VACUUM 除了清 dead tuple 之外，還有一份不能偷懶的工作：**freeze**。

dead tuple 回收的基本機制見 [Postgresql AutoVacuum 介紹](/postgresql-autovacuum/)，tuple 版本鏈見 [postgresql HOT (heap only tuple) update 深入淺出](/postgresql-hotupdate-vacuum/)，會釘住 xmin horizon 的 replication slot 見 [PostgreSQL Replication Slot 深度解析](/postgresql-replication-slot-wal-retention-deep-dive/)，整體排查方法見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)；更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)。

先講結論，後面再證明：

- XID 空間是**環**，不是線。對任何一個正常 XID，有 20 億個 XID 算「過去」、20 億個算「未來」。一列資料被插入後，它在接下來的 20 億個交易內都算過去；超過之後，它會突然「變成未來」而不可見。所以每個 database 的每張表，**至少每 20 億個交易要被 vacuum 一次**——這是官方文件的要求，不是建議。
- Freeze 是解法：VACUUM 把夠舊的 row version 標記為 frozen，視同由特殊 XID `FrozenTransactionId`（值 2）插入，永遠比所有正常 XID 舊，繞過環形比較。PostgreSQL 9.4 起 freeze 只設 tuple header 的 flag bit（`HEAP_XMIN_FROZEN`），保留原始 `xmin` 供鑑識，不改寫欄位。
- 你要監控的只有一個核心數字：`age(datfrozenxid)`。它代表「最舊未 freeze 的 XID 距離現在多遠」。其他所有門檻——50M、150M、200M、1.6B——都是圍繞這個數字設計的階梯。

## 一、為什麼 32 位元 XID 是環形比較

先把數學講清楚，後面所有參數就不用背。

正常 XID 從 3 開始（0 = Invalid、1 = Bootstrap、2 = Frozen，三個特殊值保留），一路遞增，超過 2^32 就繞回。問題是：繞回之後，新交易的 XID（例如 100）數字上比舊資料的 `xmin`（例如 4,000,000,000）小。如果用普通整數比較，舊資料會被判定為「在未來插入」而不可見——整個 database 的舊資料一起消失。

PostgreSQL 的解法是環形比較：兩個 XID 的新舊，用它們在環上的距離判斷。對目前 XID 而言，往回數 20 億個（2^31）以內算過去，往前數 20 億個以內算未來。這在「所有還活著的 XID 都擠在環的一小段弧上」時完全正確——而 freeze 的工作，就是保證這件事永遠成立：把太舊的 row version 移出環形比較的管轄，讓「還沒 freeze 的最舊 XID」永遠不會落後目前 XID 超過 20 億。

換句話說，wraparound 防護不是在防計數器繞回——計數器繞回是正常、必然、每 42.9 億個交易發生一次的事。它防的是**有未 freeze 的舊 XID 被目前 XID 追上半圈**。

還有一個常被忽略的推論：XID 消耗速度取決於交易數，不是資料量，也不是時間。一台每秒跑 5,000 個短交易的系統，一天就消耗 4.32 億個 XID，20 億的跑道只有約 4.6 天（此為算術推導，實際速率請用自己的 `pg_stat_database.xact_commit + xact_rollback` 取樣，本文不編造 benchmark）。反過來，一台一天只有幾萬個交易的系統，跑道以年計。**所以監控要用 age 的變化率換算剩餘時間，不能只看 age 的絕對值。**

## 二、Freeze 到底做了什麼：relfrozenxid 與 datfrozenxid

VACUUM freeze 一列時，不動資料本身，只在 tuple header 設 frozen flag。從此這列對所有現在與未來的交易都可見，直到被刪除為止，不再參與 XID 比較。

為了追蹤「還欠多少 freeze 工作」，系統維護兩個欄位：

| 欄位 | 意義 |
|---|---|
| `pg_class.relfrozenxid` | 這張表在上次成功推進它的 VACUUM（通常是 aggressive vacuum）結束時，表內最舊的未 freeze XID |
| `pg_database.datfrozenxid` | 該 database 內所有表 `relfrozenxid` 的最小值，即整個 database 的未 freeze 下限 |

注意 `datfrozenxid` 是**下限**（lower bound），不是即時精確值：它只在 VACUUM 更新時重算。`age(datfrozenxid)` 讀到的是「至少這麼舊」，真實的最舊未 freeze XID 只會比它新或相等。這也是為什麼監控 age 偏保守是對的——它本來就是保守估計。

另一個實務重點：**只有 VACUUM 能 freeze**。checkpoint 不能、REINDEX 不能、重啟不能、`VACUUM FULL` 雖然會重寫表但在 wraparound 緊急狀態下反而不能用（它需要分配 XID，見第五節）。而且要推進 `datfrozenxid`，system catalog 也必須被 vacuum 到，所以緊急處置時官方建議用 superuser 執行 database-wide VACUUM，否則 catalog 會卡住下限。

## 三、四個年齡門檻：一座階梯，不要混為一談

四個名字很像的參數，各看不同的時機。預設值如下（PostgreSQL 18 官方文件）：

| 參數 | 預設 | 看的是什麼 | 觸發什麼 |
|---|---|---|---|
| `vacuum_freeze_min_age` | 50,000,000 | 單一 row version 的 XID 年齡 | VACUUM 掃到時，夠老的列才 freeze；太年輕的不碰，避免剛 freeze 完就被 update 浪費工 |
| `vacuum_freeze_table_age` | 150,000,000 | 表的 `relfrozenxid` 年齡 | 下一次 VACUUM 升級為 **aggressive vacuum**：掃所有非 all-frozen 的 page，包括 all-visible 但未 all-frozen 的 page |
| `autovacuum_freeze_max_age` | 200,000,000 | 表的 `relfrozenxid` 年齡 | **Anti-wraparound autovacuum** 強制啟動——即使 autovacuum 被關閉、即使表一列 dead tuple 都沒有 |
| `vacuum_failsafe_age` | 1,600,000,000 | 表的 `relfrozenxid` 年齡 | 最後手段：取消 cost-based delay、跳過 index vacuum、停用 buffer access strategy，全速 freeze |

幾個容易踩的細節：

- **一般 VACUUM 不保證推進 `relfrozenxid`。** 它靠 visibility map 跳過沒有 dead tuple 的 page；那些 page 裡可能躺著很舊但未 freeze 的 XID。只有 aggressive vacuum（掃所有非 all-frozen page）能保證推進。這解釋了經典疑惑：「autovacuum 明明有在跑，為什麼 age 還是一直漲？」——因為它跑的是一般 vacuum，清了 dead tuple，但沒掃到舊 XID 的 page。
- `vacuum_freeze_table_age` 的有效上限被 silently cap 在 `0.95 × autovacuum_freeze_max_age`，留一點空間讓手動 VACUUM 在 anti-wraparound 觸發前先跑。`vacuum_freeze_min_age` 有效值被 cap 在 `autovacuum_freeze_max_age` 的一半。
- PostgreSQL 18 新增 eager freezing：一般 vacuum 會主動掃一些 all-visible 未 all-frozen 的 page 提前 freeze（由 `vacuum_max_eager_freeze_failure_rate`，預設 0.03 控制失敗容忍），攤平 aggressive vacuum 的尖峰成本。aggressive vacuum 仍然週期性需要，只是要掃的 page 變少。
- 調大 `autovacuum_freeze_max_age` 的代價在磁碟：`pg_xact`（commit status，每交易 2 bits）與 `pg_commit_ts`（若開啟 `track_commit_timestamp`）必須保留到該 horizon。預設 200M 約對應 50MB `pg_xact`、約 2GB `pg_commit_ts`；調到上限 20 億則約 0.5GB 與 20GB（官方文件估算）。對超大型靜態表，調大它可以拉長強制 vacuum 間隔，但要先確認這兩個目錄的空間預算。

## 四、誰會卡住 freeze：三個 horizon 釘子

Anti-wraparound vacuum 觸發了卻推進不了 age，通常不是 vacuum 的問題，而是有人釘住了 horizon。官方文件在緊急處置章節列了三個，先查它們再怪 autovacuum：

1. **Prepared transaction**：`pg_prepared_xacts` 裡 `age(transactionid)` 很大的列。兩階段提交的交易在 resolve 前一直佔著 XID，VACUUM 不能 freeze 比它新的……更精確地說，它釘住的 XID 讓 `relfrozenxid` 無法越過它。處置：commit 或 rollback 掉它。
2. **長交易 / idle in transaction**：`pg_stat_activity` 裡 `age(backend_xid)` 或 `age(backend_xmin)` 很大的 session。一個開了三天的交易，它的 snapshot xmin 釘住所有表。處置：結束它，必要時 `pg_terminate_backend`。
3. **Replication slot**：`pg_replication_slots` 裡 `age(xmin)` 或 `age(catalog_xmin)` 很大的 slot——consumer 早就下線、slot 被遺忘的經典形狀。這正是 [replication slot 深度解析](/postgresql-replication-slot-wal-retention-deep-dive/) 講的第二種傷害：slot 不只釘 WAL，也釘 XID horizon。處置：確認 owner 後 drop；若 replica 還活著，drop 後它可能需要重建。

這三者的共同點：**它們都不是表本身的問題，但後果由全 cluster 承擔**。XID 空間是 cluster 共用的，一個 database 的 `datfrozenxid` 落後，停寫的是整個 cluster（warn/stop limit 由所有 database 中最舊的 `datfrozenxid` 推導）。所以監控要看所有 database，包含沒人連的、包含 `template1` 這類容易被忘記的。

## 五、階梯的盡頭：警告、停寫、與正確的救援順序

如果 age 一路漲到接近 20 億，系統有兩道硬線（官方文件）：

- 距 wraparound 點剩 **4,000 萬**個交易時，開始在 log 發出警告：`WARNING: database "mydb" must be vacuumed within ... transactions`。
- 剩 **300 萬**個時，拒絕分配新 XID：`ERROR: database is not accepting commands that assign new transaction IDs to avoid wraparound data loss`。已在進行的交易可以繼續，但新交易只能唯讀；寫入與 TRUNCATE 會失敗。VACUUM 本身還能跑。

救援順序（官方文件現行建議，注意與舊版文件不同）：

1. Resolve 舊的 prepared transaction。
2. 結束長交易。
3. Drop 舊 replication slot。
4. 在目標 database 執行 VACUUM（database-wide 最簡單；趕時間可先 vacuum `relfrozenxid` 最舊的表）。**不要用 `VACUUM FULL`**——它需要 XID，在此狀態會失敗；**不要用 `VACUUM FREEZE`**——它做超過恢復所需的工作，拖慢救援。
5. 恢復後把 autovacuum 設定修好，否則只是把鬧鐘按掉。

特別注意：**不要停 postmaster 進 single-user mode**。舊版文件曾這樣建議，現行官方文件明說通常不必要且不建議——single-user mode 會停用 wraparound 防護本身，更危險。唯一的例外是你想在救援前先 TRUNCATE / DROP 不需要的表來省 vacuum 時間，那 300 萬的安全邊際就是留給這個的。

Multixact 是平行的一套：多個交易同時鎖同一列時，`xmax` 存的是 multixact ID，同樣 32 位元、同樣需要 freeze（`vacuum_multixact_freeze_min_age` 預設 5,000,000、`autovacuum_multixact_freeze_max_age` 預設 400,000,000、`vacuum_multixact_failsafe_age` 預設 1.6B）。大量 `SELECT ... FOR SHARE` / 外鍵檢查的系統要一併監控 `mxid_age(datminmxid)`，不要只看 XID 那條線。

## 六、可重現驗證與監控查詢

以下查詢在任何環境可直接跑（唯讀）。數字依環境而異，重點是判讀方法：

```sql
-- 1. 每個 database 的 XID 年齡（核心監控數字）
SELECT datname,
       age(datfrozenxid) AS xid_age,
       mxid_age(datminmxid) AS mxid_age,
       datallowconn
FROM pg_database
ORDER BY age(datfrozenxid) DESC;

-- 2. 最舊的表（含 TOAST，官方文件查詢）
SELECT c.oid::regclass AS table_name,
       greatest(age(c.relfrozenxid), age(t.relfrozenxid)) AS age
FROM pg_class c
LEFT JOIN pg_class t ON c.reltoastrelid = t.oid
WHERE c.relkind IN ('r', 'm')
ORDER BY age DESC
LIMIT 20;

-- 3. 三個 horizon 釘子
SELECT gid, prepared, age(transactionid) AS age
FROM pg_prepared_xacts ORDER BY age DESC;

SELECT pid, datname, state, age(backend_xid) AS xid_age,
       age(backend_xmin) AS xmin_age, xact_start
FROM pg_stat_activity
WHERE backend_xid IS NOT NULL OR backend_xmin IS NOT NULL
ORDER BY greatest(age(backend_xid), age(backend_xmin)) DESC NULLS LAST;

SELECT slot_name, slot_type, active,
       age(xmin) AS xmin_age, age(catalog_xmin) AS catalog_xmin_age
FROM pg_replication_slots;

-- 4. 目前四個門檻設定
SHOW vacuum_freeze_min_age;
SHOW vacuum_freeze_table_age;
SHOW autovacuum_freeze_max_age;
SHOW vacuum_failsafe_age;
```

判讀原則：

- `xid_age` 小於 `autovacuum_freeze_max_age`（預設 200M）屬正常區間；超過代表 anti-wraparound vacuum 已在跑或跑不動，要查第四節的三個釘子，而不是等它自己好。
- 把 age 除以你的 XID 消耗速率，換算「距離 20 億還有幾天」。速率取樣：對 `pg_stat_database` 的 `xact_commit + xact_rollback` 做兩次取樣相減除以間隔。告警門檻用天數定（例如剩餘 < 7 天告警），比用絕對 age 定更貼近真實風險。
- 觀察 aggressive vacuum 是否真的在推進：`VACUUM (VERBOSE)` 或 autovacuum log（`log_autovacuum_min_duration`）會印 `relfrozenxid` 推進前後值與 newly frozen pages。age 不降反升 + log 裡 vacuum 一直跑 = horizon 被釘住。

想親手看 freeze 發生（測試環境）：建表插入資料，`VACUUM (FREEZE, VERBOSE)` 後查 `age(relfrozenxid)` 應降到接近 0；再用 `pageinspect` 的 `heap_page_items` 看 tuple 的 `t_infomask` 是否帶 frozen flag。注意 `VACUUM FREEZE` 只適合測試與刻意的一次性場景，生產環境靠門檻階梯自然運作，不要排程無腦 FREEZE 全庫——它會 freeze 還會被改的列，製造無謂的 WAL 與 I/O。

## 七、實務檢查清單

- [ ] 監控所有 database 的 `age(datfrozenxid)` 與 `mxid_age(datminmxid)`，含沒人連的 database；告警用「換算剩餘天數」定門檻，不只看絕對值。
- [ ] 確認 autovacuum 沒被關閉；知道 anti-wraparound vacuum 即使關閉 autovacuum 也會強制觸發——它觸發代表你已經欠債，不是系統在幫你省事。
- [ ] age 超過 `autovacuum_freeze_max_age` 還不降時，先查 prepared transaction、長交易、replication slot 三個釘子，再查 autovacuum 參數。
- [ ] 大型靜態表評估調大 `autovacuum_freeze_max_age` 拉長強制 vacuum 間隔前，先算 `pg_xact` / `pg_commit_ts` 空間代價。
- [ ] 不要排程 `VACUUM FREEZE` 全庫；讓 50M/150M/200M 階梯運作，PG18 的 eager freezing 會攤平尖峰。
- [ ] log 告警接上 `must be vacuumed within` 警告字串；看到它代表只剩 4,000 萬個交易，是事故不是提醒。
- [ ] 演練救援順序：resolve prepared → 結束長交易 → drop slot → superuser database-wide VACUUM；不用 `VACUUM FULL`、不用 `VACUUM FREEZE`、不進 single-user mode。
- [ ] 下線 CDC / replication consumer 時 drop slot 寫進流程（同 replication slot 文）；遺忘的 slot 同時釘 WAL 與 XID horizon。
- [ ] 大量共享列鎖（`FOR SHARE`、外鍵）的系統額外監控 multixact age，不要只看 XID。

延伸閱讀：[PostgreSQL Index Only Scan 為什麼還在讀 Heap？Visibility Map 與 Heap Fetches 深度解析](/postgresql-visibility-map-index-only-scan-heap-fetches/) — freeze 推進的是 visibility map 的 all-frozen bit，與 all-visible bit 同住一張 map，兩篇對照看 VACUUM 同時維護的兩種狀態。

延伸閱讀：[PostgreSQL Snapshot 與 xmin Horizon 深度解析：為什麼一個 idle in transaction 擋住全庫 VACUUM？](/postgresql-snapshot-xmin-horizon-deep-dive/) — 三個 horizon 釘子的共同根源是 snapshot 的 xmin，本文拆 ProcArray 與 backend_xmin 如何決定 VACUUM 能回收到哪。

## 參考資料

- [PostgreSQL 文件：Routine Vacuuming（24.1.5 Preventing Transaction ID Wraparound Failures）](https://www.postgresql.org/docs/18/routine-vacuuming.html)
- [PostgreSQL 文件：Vacuuming 設定（vacuum_freeze_min_age / vacuum_failsafe_age 等）](https://www.postgresql.org/docs/18/runtime-config-vacuum.html)

延伸閱讀：[PostgreSQL Subtransaction 深度解析：為什麼第 65 個 SAVEPOINT 讓全庫查詢一起變慢？](/postgresql-subtransaction-overflow-pg-subtrans-deep-dive/) — subtransaction 也消耗真實 XID，且超過 64 個後可見性判斷改走 pg_subtrans SLRU，是 XID 成本的另一面。

延伸閱讀：[PostgreSQL Prepared Transaction 深度解析：一筆被遺忘的 PREPARE TRANSACTION，如何凍住全庫 VACUUM？](/postgresql-prepared-transaction-two-phase-commit-deep-dive/) — 孤兒 prepared 交易的 XID 年齡只漲不跌，是 wraparound 停機保護的隱形推手。
