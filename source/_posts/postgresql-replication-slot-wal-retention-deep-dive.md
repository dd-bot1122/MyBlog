---
photos:
    - "/images/og/postgresql-replication-slot-wal-retention-deep-dive.png"
title: PostgreSQL Replication Slot 深度解析：為什麼 pg_wal 塞爆磁碟、VACUUM 也跟著停下來
date: 2026-12-22 09:16:00
updated: 2027-01-02 09:16:00
tags: [PostgreSQL, WAL, Replication, CDC, Vacuum]
categories: [PostgreSQL, WAL]
keywords: PostgreSQL,replication slot,pg_replication_slots,restart_lsn,confirmed_flush_lsn,max_slot_wal_keep_size,idle_replication_slot_timeout,wal_status,catalog_xmin,WAL retention,logical decoding,CDC
description: "pg_wal 一直長、max_wal_size 形同虛設，多半是沒人消費的 replication slot 釘住 restart_lsn。本文拆三個保留機制、wal_status 四狀態與兩個保險絲的取捨，附可重現 SQL。"
lang: zh-tw
hreflang:
    zh-TW: /postgresql-replication-slot-wal-retention-deep-dive/
    en: /postgresql-replication-slot-wal-retention-deep-dive-en/
---

## 前言：磁碟警報響的時候，兇手通常不在表裡

半夜收到磁碟使用率警報，進去一看 `pg_wal` 佔了幾百 GB。`max_wal_size` 明明設 1GB，checkpoint 也正常在跑，為什麼 WAL segment 只增不減？手動 `CHECKPOINT` 也清不掉。這是 PostgreSQL 維運最經典的事故形狀之一，而答案幾乎永遠是同一個：**有一個 replication slot 沒人在消費，它的 `restart_lsn` 釘在過去，checkpoint 不敢回收它之後的任何 WAL。**

更陰險的是，slot 釘住的不只是 WAL 檔案。Logical slot 還釘住 `catalog_xmin`，physical slot 透過 hot standby feedback 釘住 `xmin`——也就是說，一個被遺忘的 CDC slot 可以同時讓磁碟爆掉、讓 VACUUM 清不掉 dead tuple、讓表膨脹，然後你查 autovacuum 參數查半天，因為問題根本不在 autovacuum。

WAL 本身的寫入與 recovery 機制見 [postgresql WAL (Write-Ahead Logging) 機制](/postgresql-wal-introduce/)，dead tuple 回收見 [Postgresql AutoVacuum 介紹](/postgresql-autovacuum/)，用 Rust 消費 logical replication 的實作見 [pg-walstream: High-Performance PostgreSQL WAL Streaming in Rust](/pg-walstream-rust-postgresql-wal-streaming/)，整體排查方法見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)；更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)。

先講結論，後面再證明：

- Replication slot 是「保證不遺失」的承諾，代價是**保留量預設無上限**：`max_slot_wal_keep_size` 預設 `-1`（不限），`idle_replication_slot_timeout`（PostgreSQL 18 新增）預設 `0`（停用）。兩個保險絲出廠都是關的。
- 判斷一個 slot 危不危險，不要只看 `active`，要看三個數字：`restart_lsn` 距離現在多遠、`wal_status` 是什麼、`inactive_since` 多久了。
- 上限不是免費的：`max_slot_wal_keep_size` 觸發時 slot 被 invalidate（`wal_status = 'lost'`），consumer 無法續傳，必須重建 slot 並重新同步。你是在「primary 磁碟爆掉」和「consumer 需要 resync」之間選一個，選哪邊要先想清楚、並且兩邊都要有告警。

## 一、Slot 到底保留了什麼：三個 horizon

Slot 是 cluster 層級、crash-safe 的持久物件（狀態存在 `pg_replslot/` 目錄下，restart 後還在）。它對 primary 施加三種保留，全部可以在 `pg_replication_slots` 看到：

| 欄位 | 保留什麼 | 釘住的後果 |
|---|---|---|
| `restart_lsn` | consumer 之後可能還需要的最舊 WAL 位置 | checkpoint 不能回收此 LSN 之後的 WAL segment，`pg_wal` 單調成長 |
| `xmin` | slot 需要保留的最舊交易 | VACUUM 不能移除被此交易之後刪除的 tuple（physical slot 主要來自 standby 的 hot standby feedback） |
| `catalog_xmin` | logical decoding 需要的系統目錄最舊交易 | VACUUM 不能移除 catalog 中被此交易之後刪除的 tuple，DDL 頻繁時 catalog 膨脹 |

為什麼 logical slot 需要 `catalog_xmin`？Logical decoding 是事後把 WAL 裡的 heap change 翻譯回「哪張表、哪個欄位、什麼型別」，翻譯當下需要查當時版本的 catalog。如果 catalog 的舊版本被 vacuum 掉，解碼就會出錯或直接失敗。所以 logical slot 從建立那一刻起就把 catalog horizon 釘住，直到 consumer 持續往前確認為止。

這解釋了一個常見的誤診：表膨脹、autovacuum 一直跑但 `n_dead_tup` 不降、log 裡出現 `removing dead row versions` 數量很少。先別調 `autovacuum_vacuum_scale_factor`，先查是不是有 slot 的 `xmin` / `catalog_xmin` 停在很久以前（第六節有查詢）。

## 二、restart_lsn 與 confirmed_flush_lsn：兩個 LSN 不要混為一談

Logical slot 有兩個容易混淆的 LSN：

- **`confirmed_flush_lsn`**：consumer 已確認收到的位置。這個 LSN 之前 commit 的交易，資料已經送出去了、拿不回來。它代表「進度」。
- **`restart_lsn`**：primary 還必須保留的最舊 WAL。它代表「保留下限」，永遠小於等於 `confirmed_flush_lsn`。

兩者之間有差距是正常的：decoding 需要從某個一致性點重新開始，primary 必須保留能重建 snapshot 的 WAL。但差距**持續拉大**就是警訊，常見原因有兩個：

1. **Consumer 停了或很慢**：`confirmed_flush_lsn` 不動，`restart_lsn` 自然也不動，WAL 一直累積。這是最常見的事故。
2. **有長交易沒結束**：即使 consumer 正常 ack，一個長時間未 commit 的交易會讓 decoding 的 candidate xmin 無法推進，`restart_lsn` 被釘在那個交易開始附近。症狀是 `confirmed_flush_lsn` 在前進、`restart_lsn` 卻不動——這時去重啟 consumer 沒用，要找那個長交易（`pg_stat_activity` 裡 `xact_start` 很舊的 session，或 prepared transaction）。

Physical slot 沒有 `confirmed_flush_lsn`（為 NULL），只有 `restart_lsn`，邏輯相同：standby 斷線越久，primary 保留越多。

## 三、wal_status 四狀態：slot 的健康燈號

`pg_replication_slots.wal_status` 是官方定義的四個狀態，監控應該直接以它為準，而不是自己猜：

| `wal_status` | 意義 | 該做什麼 |
|---|---|---|
| `reserved` | 需要的 WAL 在 `max_wal_size` 範圍內，checkpoint 本來就會保留 | 正常 |
| `extended` | 已超過 `max_wal_size`，靠 slot（或 `wal_keep_size`）額外保留 | consumer 落後中，觀察趨勢 |
| `unreserved` | 已超過 `max_slot_wal_keep_size` 上限，所需 WAL 將在下一個 checkpoint 被移除；consumer 若及時追上可回到 `reserved`/`extended` | 立刻處理：救 consumer 或接受 slot 失效 |
| `lost` | slot 已失效，無法再用 | drop 後重建，consumer 重新同步 |

搭配的 `safe_wal_size` 表示「還能再寫多少 WAL 而不讓 slot 進入 `lost`」；當 `max_slot_wal_keep_size = -1`（預設）或 slot 已 `lost` 時它為 NULL——換句話說，預設設定下你連「還剩多少緩衝」都沒有數字可看，這本身就是應該改掉預設的理由。

PostgreSQL 17 起還有 `invalidation_reason` 欄位記錄失效原因：`wal_removed`（WAL 被移除）、`rows_removed`（logical slot 需要的 catalog 列被移除）、`wal_level_insufficient`（`wal_level` 被調低到無法 decoding）、`idle_timeout`（下一節）。事故覆盤時先看這個欄位，不要靠猜。

## 四、兩個保險絲：max_slot_wal_keep_size 與 idle_replication_slot_timeout

### max_slot_wal_keep_size（PostgreSQL 13+，以「量」為限）

```ini
# postgresql.conf，可 reload 生效（sighup context）
max_slot_wal_keep_size = 50GB
```

語意是距離上限：checkpoint 時，若某 slot 的 `restart_lsn` 落後目前 WAL 寫入位置超過這個值，保留下限被往前拉，落後的 slot 被 invalidate，log 會留下 `invalidating obsolete replication slot`。注意它和 `wal_keep_size` 的關係：`wal_keep_size` 是「無條件保留的地板」（給不用 slot 的 standby 用，預設 0），slot 只有在地板之上還落後才會被 invalidate；兩者不是互相競爭，而是地板與天花板。

怎麼定值？用公式，不要用感覺：

```
max_slot_wal_keep_size ≈ 尖峰 WAL 產生速率 × 你願意容忍的 consumer 中斷時間
                         且必須 < 磁碟可用空間 − max_wal_size − 安全邊際
```

WAL 速率可以從 `pg_stat_wal` 的 `wal_bytes` 在尖峰時段取樣估算（實測數字依環境而異，本文不編造 benchmark）。定完之後記得：**上限觸發等於 consumer 需要 resync**，所以 `wal_status = 'lost'` 必須是告警事件，而不是「系統自動處理了所以沒事」。

### idle_replication_slot_timeout（PostgreSQL 18+，以「時間」為限）

```ini
# postgresql.conf，可 reload 生效；0 = 停用（預設）
idle_replication_slot_timeout = 3d
```

它 invalidate 閒置超過指定時間的 slot，閒置時間從 `inactive_since`（slot 被釋放的時間）起算，檢查發生在 checkpoint 時，所以實際失效可能比期限晚到一個 `checkpoint_timeout`（預設 5 分鐘），手動 `CHECKPOINT` 可以立即觸發檢查。兩個豁免：不保留 WAL 的 slot、以及 standby 上從 primary 同步過來的 synced slot（`synced = true`，本來就設計成閒置）。

兩個保險絲解決的是不同事故形狀：`max_slot_wal_keep_size` 防「consumer 還連著但追不上、WAL 產生又快」，`idle_replication_slot_timeout` 防「consumer 早就被下線了、slot 被遺忘在那裡慢慢吃磁碟」。後者在 WAL 速率低的系統上尤其陰險——量上限可能幾個月都不觸發，但 slot 的 `catalog_xmin` 一直釘著。實務建議兩個都設：量上限守磁碟、時間上限守遺忘，且時間上限要長於你最長的計畫性維護窗口（例如長週末停機），否則維護回來發現 slot 被自己設的保險絲打掉。

版本注意：`idle_replication_slot_timeout` 在 17 以前不存在，設定檔範本跨版本共用時要做版本條件，否則舊版會直接拒絕啟動（unrecognized configuration parameter）。

## 五、Slot、wal_keep_size、WAL archive：三種保留策略怎麼選

| 策略 | 保證 | 失敗模式 | 適合 |
|---|---|---|---|
| Replication slot | consumer 落後再多都不遺失（直到保險絲觸發） | 磁碟被保留的 WAL 塞爆 | CDC、logical replication、重要 standby |
| `wal_keep_size` | 固定保留量，磁碟用量可預測 | standby 落後超過保留量就必須重建（reclone） | 有 archive 兜底的 standby |
| WAL archive（PITR） | WAL 移出 primary 磁碟，保留期由 archive 政策決定 | archive 故障時 WAL 在 primary 累積；還原需要 base backup + replay | 備份、長時間保留、standby catch-up 兜底 |

常見的成熟組合是 slot + 量上限 + archive：slot 保證即時性，量上限保住 primary，archive 讓失效的 standby 還能 catch-up 而不是 reclone。只用 slot 不設上限，等於把 primary 的可用性押在每個 consumer 永遠不故障上。

另外一個近年變化：PostgreSQL 17 起 logical slot 可以標記為 failover slot（`failover = true`），同步到 standby，failover 後 logical replication 能從新 primary 續傳；standby 上同步過來的 slot `synced = true`，不能在 standby 上直接 decoding 或手動 drop。設計 HA 時要把「slot 在 failover 後還在不在」納入演練，而不是 failover 當天才發現 CDC 斷了。

## 六、可重現驗證：親手看 slot 釘住 WAL

以下腳本在測試環境執行（需要 `wal_level = logical` 才能建 logical slot；physical slot 不需要）。數字依環境而異，重點是觀察狀態變化：

```sql
-- 1. 建一個沒人消費的 logical slot（test_decoding 需另外安裝；
--    沒有的話可用 pgoutput，效果相同）
SELECT pg_create_logical_replication_slot('demo_slot', 'pgoutput');

-- 2. 產生一些 WAL
CREATE TABLE demo AS SELECT generate_series(1, 100000) AS id;
CHECKPOINT;

-- 3. 看 slot 釘住了多少
SELECT slot_name, slot_type, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal,
       pg_size_pretty(safe_wal_size) AS headroom,
       xmin, catalog_xmin, inactive_since
FROM pg_replication_slots;

-- 4. 設定量上限並觸發 checkpoint，觀察 wal_status 變化
--    （先在 postgresql.conf 或 ALTER SYSTEM 設定
--     max_slot_wal_keep_size 為小值並 reload）
CHECKPOINT;
SELECT slot_name, wal_status, invalidation_reason FROM pg_replication_slots;

-- 5. 清理：slot 必須先 inactive 才能 drop
SELECT pg_drop_replication_slot('demo_slot');
```

日常監控查詢（primary 上執行，建議納入排程告警）：

```sql
SELECT slot_name, slot_type, active, wal_status, invalidation_reason,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal,
       pg_size_pretty(safe_wal_size) AS headroom,
       clock_timestamp() - inactive_since AS inactive_for,
       xmin, catalog_xmin
FROM pg_replication_slots
ORDER BY pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) DESC NULLS LAST;
```

告警建議（門檻依環境調整）：`wal_status IN ('unreserved','lost')` 立即告警；`active = false` 且 `inactive_for` 超過你定義的維護窗口告警；`retained_wal` 佔磁碟可用空間比例持續上升告警。只監控磁碟使用率是最後一道防線，監控 slot 是第一道。

事故處置順序：先確認 slot 的 owner（誰建的、consumer 是誰、還要不要），再決定救 consumer、advance 還是 drop。緊急需要釋放 WAL 時，`pg_replication_slot_advance('slot_name', pg_current_wal_lsn())` 可以把 logical slot 往前推，但這等於**丟棄中間的變更**，consumer 之後必須能接受資料缺口或重新同步；操作前先停掉 consumer 避免競態。直接 drop 前若 slot 仍 active，要先 `pg_terminate_backend(active_pid)`，否則 drop 會失敗——而這也提醒你：active 的 slot 背後有活著的 consumer，drop 它是業務決策，不是清理動作。

## 七、實務檢查清單

- [ ] 盤點所有 slot：名稱、類型、owner、consumer、預期中斷容忍時間。沒有 owner 的 slot 就是下一個事故。
- [ ] `max_slot_wal_keep_size` 設有限值（依 WAL 速率 × 容忍中斷時間，且小於磁碟邊際），不要留預設 `-1`。
- [ ] PostgreSQL 18+ 加設 `idle_replication_slot_timeout`，長於最長計畫性維護窗口；17 以下用監控告警補位。
- [ ] 監控 `pg_replication_slots`：`wal_status`、`retained_wal`、`inactive_for`、`safe_wal_size`，`lost` 與 `unreserved` 都要告警。
- [ ] 表膨脹或 vacuum 無效時，先查 slot 的 `xmin` / `catalog_xmin`，再查 autovacuum 參數。
- [ ] `confirmed_flush_lsn` 前進但 `restart_lsn` 不動時，找長交易與 prepared transaction，不要重啟 consumer。
- [ ] 演練 slot 失效後的 resync 流程（重建 slot、重新 snapshot / reclone），並確認 archive 能兜底 standby。
- [ ] HA 架構確認 failover slot（17+）與 synced slot 的行為，failover 演練包含 CDC 續傳驗證。
- [ ] 下線任何 CDC / replication consumer 時，把 drop slot 寫進下線流程，而不是靠人記得。

延伸閱讀：[PostgreSQL Checkpoint 與 Full Page Writes：為什麼改一列，WAL 卻寫了 8KB？](/postgresql-checkpoint-full-page-writes-wal-amplification/) — slot 決定 WAL 能回收到哪，checkpoint 則決定 WAL 產生多快；FPI 是產生側的放大源，兩個問題要分開量。

延伸閱讀：[PostgreSQL Snapshot 與 xmin Horizon 深度解析：為什麼一個 idle in transaction 擋住全庫 VACUUM？](/postgresql-snapshot-xmin-horizon-deep-dive/) — slot 釘住的 xmin/catalog_xmin 與長交易的 backend_xmin 是同一條 horizon，本文拆 snapshot 三元組與四類釘子。

延伸閱讀：[PostgreSQL Logical Decoding 深度解析：WAL 明明是物理紀錄，CDC 事件是怎麼被「重組」出來的？](/postgresql-logical-decoding-reorder-buffer-snapbuild-deep-dive/) — slot 釘住的 `catalog_xmin` 正是 SnapBuild 還原歷史 catalog 需要的邊界，本文拆 decode / ReorderBuffer / SnapBuild 如何把交錯 WAL 重組成 commit 順序事件。

## 參考資料

- [PostgreSQL 文件：pg_replication_slots](https://www.postgresql.org/docs/18/view-pg-replication-slots.html)
- [PostgreSQL 文件：Replication 設定（max_slot_wal_keep_size / idle_replication_slot_timeout）](https://www.postgresql.org/docs/18/runtime-config-replication.html)
- [PostgreSQL 文件：Logical Decoding](https://www.postgresql.org/docs/18/logicaldecoding.html)

延伸閱讀：邏輯複寫開啟 `two_phase` 後，prepared 交易會在 subscriber 端再長一份——[PostgreSQL Prepared Transaction 深度解析：一筆被遺忘的 PREPARE TRANSACTION，如何凍住全庫 VACUUM？](/postgresql-prepared-transaction-two-phase-commit-deep-dive/) 拆兩階段提交的狀態落地與孤兒處置。
