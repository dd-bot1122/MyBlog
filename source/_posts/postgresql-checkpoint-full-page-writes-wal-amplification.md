---
photos:
    - "/images/og/postgresql-checkpoint-full-page-writes-wal-amplification.png"
title: PostgreSQL Checkpoint 與 Full Page Writes：為什麼改一列，WAL 卻寫了 8KB？
date: 2026-12-25 09:16:00
updated: 2026-12-31 09:16:00
tags: [PostgreSQL, WAL, Checkpoint, Performance, Tuning]
categories: [PostgreSQL, WAL]
keywords: PostgreSQL,checkpoint,full_page_writes,full page image,FPI,wal_fpi,pg_stat_wal,pg_stat_checkpointer,max_wal_size,checkpoint_timeout,checkpoint_completion_target,wal_compression,torn page,WAL amplification
description: "Checkpoint 之後，每頁第一次被改都要把整頁 8KB 寫進 WAL（full page image），這是 WAL 放大的主要來源。本文拆 torn page、redo point、觸發條件與 pg_stat_wal/pg_stat_checkpointer 的判讀，附可重現 SQL。"
lang: zh-tw
---

## 前言：UPDATE 一列，WAL 漲了幾十倍

你盯著監控看 WAL 產生速率，發現一個規律：每隔幾分鐘就有一波尖峰，尖峰過後又回到平穩。同一支 UPDATE，尖峰期間產生的 WAL 是平穩期的幾十倍，資料量卻沒變。更奇怪的是，尖峰的節奏跟 `checkpoint_timeout`（預設 5 分鐘）幾乎完全對齊。

這不是 bug，是 PostgreSQL 為了 crash recovery 付的保險費：**checkpoint 之後，每個 page 第一次被修改時，WAL 裡要附上整個 page 的影像（full page image，FPI）**。改一列的邏輯變更可能只有幾十 bytes，但第一筆碰到那一頁的 WAL record 要帶 8KB。理解這件事，你才能正確判讀 WAL 量、調 checkpoint 參數，也才知道為什麼「把 `full_page_writes` 關掉」幾乎永遠是錯的答案。

WAL 的基本模型見 [postgresql WAL (Write-Ahead Logging) 機制](/postgresql-wal-introduce/)，WAL segment 何時能回收、被誰釘住見 [PostgreSQL Replication Slot 深度解析](/postgresql-replication-slot-wal-retention-deep-dive/)，dirty page 在被淘汰前由誰寫出、clock sweep 如何挑 victim 見 [PostgreSQL Shared Buffers 深度解析](/postgresql-shared-buffers-clock-sweep-deep-dive/)，整體排查方法見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)；更多同主題文章在 [PostgreSQL WAL, Logical Replication and CDC](/topics/postgresql-wal-replication-cdc/) 與 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)。

先講結論，後面再證明：

- FPI 防的是 **torn page**：8KB page 不是原子寫入，斷電可能只寫一半。沒有整頁影像，WAL 的增量 record 無法套用到一個半新半舊的 page 上，資料就救不回來。
- WAL 量主要由「**每個 checkpoint 區間內碰到多少個不同的 page**」決定，而不是改了多少列。隨機更新打散在全表時，幾乎每一筆 UPDATE 都在付 8KB。
- 調 checkpoint 本質是三方取捨：checkpoint 越稀疏，FPI 越少、寫入越平滑，但 crash recovery 要重播的 WAL 越多、磁碟上保留的 WAL 也越多。沒有免費的午餐，只有量測後的選擇。

## 一、Checkpoint 到底做了什麼

Checkpoint 是 checkpointer 程序執行的一次「落盤」動作，核心步驟是：把 shared buffers 裡所有 dirty page 寫回各自的 data file、對檔案做 fsync 確保真的到達儲存裝置、然後在 WAL 裡寫一筆 checkpoint record，標出新的 **redo point**。

Redo point 的意義是 recovery 的起點：它之前的資料變更都已經反映在 data file 裡，crash 後只需要從 redo point 開始重播 WAL。所以 checkpoint 同時決定三件事：

1. **Recovery 時間上限**：redo point 之後的 WAL 越多，crash 後重播越久。
2. **WAL 回收邊界**：redo point 之前的 WAL segment 在沒有 archiving 需求、沒有 replication slot 釘住的前提下可以被回收或刪除（slot 釘住的情況見 replication slot 文）。
3. **FPI 的重置點**：下一個區間裡，每頁的第一次修改又要重新附整頁影像——這是本文的主角。

觸發 checkpoint 的條件主要有兩個，誰先到誰觸發：

| 參數 | 預設 | 意義 |
|---|---|---|
| `checkpoint_timeout` | 5min | 距上次 checkpoint 的最大時間間隔（timed checkpoint） |
| `max_wal_size` | 1GB | 自上次 checkpoint 以來 WAL 接近此量就觸發（requested checkpoint），是 soft limit |

另外還有手動 `CHECKPOINT` 指令、正常關機、base backup 等也會觸發。預設值是為「小機器也能跑」設計的，不是為你的生產負載設計的——寫入量大的系統用預設值，幾乎必然是被 `max_wal_size` 一直催著跑 requested checkpoint。

寫入的節奏由 `checkpoint_completion_target`（預設 0.9，PostgreSQL 14 起）控制：checkpointer 把 dirty page 的寫出攤在預估 checkpoint 區間的 90% 時間裡，避免一次把 I/O 打滿。但注意它攤的是「寫 data file」的 I/O，攤不了 FPI 造成的 WAL 寫入——那是前景交易自己付的。

## 二、Torn page：為什麼增量 WAL 不夠

PostgreSQL 的 page 是 8KB（編譯時決定，絕大多數安裝都是 8KB），但底層儲存的原子寫入單位通常小得多，常見是 512 bytes 或 4KB sector。OS 把一個 8KB page 寫下去，實際上是多次 sector 寫入。如果在寫到一半時斷電或 OS crash，磁碟上的 page 就會是「前半新、後半舊」的 torn page。

問題在於 WAL record 記錄的是增量：「把 offset X 的 tuple 改成這樣」。增量重播的前提是 page 的基底是完好的某個版本；torn page 既不是舊版也不是新版，增量套上去只會得到垃圾，而且可能連 page header 的 checksum 都對不上。

FPI 的解法很直接：**每個 page 在 checkpoint 後第一次被修改時，先把修改前的整頁影像寫進 WAL**。Recovery 時先用影像把 page 還原成已知完好的版本，再套用後續增量。之後同一頁的修改就只需要增量，直到下一個 checkpoint 重新重置——因為 checkpoint 已保證那一頁的新版本落盤，torn 的風險窗口重新打開，才需要再保一次險。

機制上，判斷「這頁需不需要 FPI」看的是 page header 裡的 LSN（`pd_lsn`，最後一次修改這頁的 WAL 位置）與目前 checkpoint 的 redo point 的比較：page 的 LSN 還在 redo point 之前，代表這是 checkpoint 後第一次碰它，就要附影像。這也解釋了為什麼 FPI 是「每頁每區間最多一次」，而不是「每筆交易一次」。

## 三、WAL 放大的形狀：碰到的頁數，不是改的列數

把上面的規則推到工作負載形狀，結論很不直覺：

- **熱點更新**（反覆改同一批 page）：FPI 只付一次，之後全是增量，WAL 量接近邏輯變更量。這是最便宜的形狀。
- **隨機更新打散全表**：每個 checkpoint 區間內，幾乎每筆 UPDATE 都碰到一頁「本區間還沒被改過」的 page，幾乎每筆都付 8KB。算術例子：區間內隨機更新 10,000 個不同 page，光 FPI 就是約 80MB WAL，而邏輯變更本身可能只有幾 MB——這是算術推導，不是實測，但量級就是這麼來的。
- **Append-only 寫入**：新資料集中在少數新 page，FPI 占比低；但要注意 index page 同樣適用 FPI 規則，B-tree 隨機插入時 index 側的 FPI 可能比 heap 側還多。

所以「WAL 為什麼這麼大」的正確第一問不是「改了多少資料」，而是「**checkpoint 多久一次、區間內碰到多少不同 page**」。量測工具是 `pg_stat_wal` 的 `wal_fpi`（FPI 總數）與 `wal_bytes`（WAL 總量）：兩者做差分，就能算出 FPI 占 WAL 的比例。比例高，槓桿在 checkpoint 間距與 `wal_compression`；比例低，WAL 大就是真的變更量大，調 checkpoint 沒用。

`wal_compression`（預設 `off`，可選 `pglz`，視編譯支援還有 `lz4`、`zstd`）只壓縮 FPI，不壓增量 record。Page 影像通常有大量零與重複內容，壓縮率往往不錯，代價是前景交易的 CPU。它壓的是 WAL 量與後續的 archiving / replication 傳輸量，不減少 data file 的寫入。

## 四、一個容易被忽略的放大源：hint bits 與 checksums

還有一種「沒寫資料卻產生 WAL」的情況。讀取 tuple 時，PostgreSQL 會把「插入它的交易已 commit」這類結論寫回 tuple header 的 hint bits，免得每次都查 commit log。Hint bit 是非關鍵修改，傳統上不寫 WAL。

但有兩個開關會改變這件事：

- `wal_log_hints = on`：hint bit 修改也要在 checkpoint 後第一次碰頁時附 FPI。這是 `pg_rewind` 的前提之一（或用 data checksums 替代）。
- **Data checksums 開啟時，hint bit 更新一律 WAL-logged**，`wal_log_hints` 設定被忽略——因為改了 page 就改了 checksum，torn page 時需要影像才能修復。

關鍵的版本變化：**PostgreSQL 18 起，`initdb` 預設啟用 data checksums**（可用 `--no-data-checksums` 關閉；`pg_upgrade` 上來的 cluster 保留原設定）。也就是說，全新 PG18 cluster 上，一次 bulk load 之後的第一次全表掃描，可能因為逐頁設定 hint bits 而產生大量 FPI——「SELECT 寫了幾百 MB WAL」就是這麼來的。處置不是關 checksums，而是預期它：bulk load 後主動跑一次掃描或 `VACUUM` 把 hint bits 一次設好，讓成本發生在你選的時間。

## 五、可重現的驗證方法

在測試環境（不要在生產上隨意 `CHECKPOINT`，它需要 superuser 且會造成 I/O 尖峰）可以這樣驗證 FPI 行為。`EXPLAIN (ANALYZE, WAL)`（PostgreSQL 13+）會直接報告該語句產生的 WAL records、FPI 數與 bytes：

```sql
CREATE TABLE fpi_demo (id int PRIMARY KEY, payload text);
INSERT INTO fpi_demo SELECT g, repeat('x', 100) FROM generate_series(1, 100000) g;

CHECKPOINT;  -- 重置 FPI 窗口（superuser）

-- 第一次更新：每碰一頁付一次 FPI，fpi 應明顯大於 0
EXPLAIN (ANALYZE, WAL) UPDATE fpi_demo SET payload = repeat('y', 100) WHERE id % 100 = 0;

-- 立刻再跑同樣形狀的更新：頁面本區間已付過 FPI，fpi 應接近 0、bytes 大幅下降
EXPLAIN (ANALYZE, WAL) UPDATE fpi_demo SET payload = repeat('z', 100) WHERE id % 100 = 0;
```

預期方向（非實測數字）：第一次的 `WAL: records=... fpi=... bytes=...` 中 fpi 與碰到的 page 數同量級，第二次 fpi 接近 0、bytes 只剩增量。實際數字依 page 填充與 index 而定，留給讀者在自己的環境量。

生產環境的判讀用累計計數器做差分，不要看絕對值：

```sql
-- PostgreSQL 17+：checkpointer 專屬 view
SELECT num_timed, num_requested, buffers_written,
       round((write_time / 1000)::numeric, 1) AS write_seconds,
       round((sync_time / 1000)::numeric, 1) AS sync_seconds
FROM pg_stat_checkpointer;

-- FPI 占比：兩次取樣做差分後計算
SELECT wal_records, wal_fpi, wal_bytes FROM pg_stat_wal;
```

判讀要點：

- `num_requested` 持續遠多於 `num_timed`：checkpoint 被 `max_wal_size` 催著跑，間距太短，FPI 被反覆重置。先考慮放大 `max_wal_size`，而不是縮短 `checkpoint_timeout`。
- `sync_time` 占 checkpoint 時間比例高：瓶頸在 fsync / 儲存延遲，不是寫入量；放大間距只能減少次數，治不了單次同步慢。
- PostgreSQL 16 以前沒有 `pg_stat_checkpointer`，對應欄位在 `pg_stat_bgwriter`：`checkpoints_timed`、`checkpoints_req`、`checkpoint_write_time`、`checkpoint_sync_time`、`buffers_checkpoint`。升級 PG17 後監控查詢要跟著改，欄位是被搬走而不是改名保留。
- `log_checkpoints`（PostgreSQL 15+ 預設開啟）會在 log 裡留下每次 checkpoint 的寫入量與耗時；`checkpoint_warning`（預設 30s）則在 checkpoint 間隔異常短時警告，log 裡出現它就是 `max_wal_size` 太小的直接證據。

## 六、調校的取捨：三個旋鈕，一條邊界

**放大 `max_wal_size` / `checkpoint_timeout`**：checkpoint 變稀疏，FPI 總量下降、寫入更平滑。代價是 crash recovery 要重播更多 WAL（redo point 更舊）、磁碟上要保留更多 WAL segment。Recovery 時間有沒有 SLA，先回答這個再決定能放多大。`min_wal_size`（預設 80MB）則控制回收時保留多少 segment 預先配置重用，避免尖峰時反覆建立新檔案，一般跟著 `max_wal_size` 同步放大即可。

**`wal_compression`**：不改 checkpoint 節奏，直接縮小 FPI。CPU 有餘裕、WAL 要 archiving 或跨機房 replication 時通常值得開 `lz4`（若編譯支援）；CPU 已是瓶頸時先量測再決定。

**不要關 `full_page_writes`**：關掉確實立刻省 WAL，但 torn page 一旦發生就是不可修復的損毀，而且 `pg_rewind` 也要求它開啟。只有在儲存層能保證 8KB 原子寫入（例如特定檔案系統與硬體組合，且你能證明）時才有討論空間；一般雲端 block storage 不在此列。這是邊界，不是旋鈕。

最後提醒互動關係：checkpoint 決定 WAL 能回收到哪，但 replication slot、`wal_keep_size`、archiving 失敗都能把回收邊界往後釘——`max_wal_size` 調再大，slot 不消費，`pg_wal` 照樣漲。兩個問題要分開量：FPI 占比看 `pg_stat_wal`，保留邊界看 `pg_replication_slots`。

## 七、實務檢查清單

- [ ] WAL 量異常先算 FPI 占比（`pg_stat_wal` 兩次取樣差分：`wal_fpi` 增量 × 8KB 對 `wal_bytes` 增量），再決定調 checkpoint 還是查變更量。
- [ ] `num_requested` >> `num_timed`（PG17+ `pg_stat_checkpointer`，PG16- 看 `pg_stat_bgwriter`）代表 `max_wal_size` 太小；log 出現 `checkpoint_warning` 是同一件事的證據。
- [ ] 放大 checkpoint 間距前，先定 crash recovery 時間預算與 `pg_wal` 磁碟預算；兩者都沒有上限時才談「越大越好」。
- [ ] 隨機更新型負載評估 WAL 成本時，用「區間內不同 page 數 × 8KB」估 FPI，不要用邏輯變更量估。
- [ ] CPU 有餘裕且 WAL 要封存/複寫時，評估 `wal_compression = lz4`（確認編譯支援）；它只壓 FPI。
- [ ] 全新 PG18 cluster 預設 data checksums 開啟：bulk load 後主動 `VACUUM` 或掃描一次，把 hint bit 的 FPI 成本放在可控時段，不要讓第一次正式查詢付。
- [ ] `sync_time` 占比高時查儲存 fsync 延遲，不要只靠放大間距掩蓋。
- [ ] 不要關 `full_page_writes`；除非儲存保證原子寫入且有證據，否則它是用資料完整性換 WAL 量。
- [ ] `pg_wal` 漲的時候分開查：FPI 產生速率（本文）與回收邊界被釘（replication slot / archiving）是兩個不同的問題。

延伸閱讀：[PostgreSQL Logical Decoding 深度解析：WAL 明明是物理紀錄，CDC 事件是怎麼被「重組」出來的？](/postgresql-logical-decoding-reorder-buffer-snapbuild-deep-dive/) — 本文講 WAL 在產生側如何放大，logical decoding 則是 WAL 被讀出後如何重組成 CDC 事件，含大交易 spill 與 streaming 的成本去向。

## 參考資料

- [PostgreSQL 文件：WAL 設定（full_page_writes、wal_compression、wal_log_hints）](https://www.postgresql.org/docs/18/runtime-config-wal.html)
- [PostgreSQL 文件：pg_stat_checkpointer](https://www.postgresql.org/docs/18/monitoring-stats.html)
- [PostgreSQL 文件：pg_rewind（wal_log_hints / data checksums 前提）](https://www.postgresql.org/docs/18/app-pgrewind.html)
