---
title: PostgreSQL 19 REPACK：不用停機回收表膨脹，代價是什麼？
date: 2026-12-19 09:16:00
updated: 2026-12-28 09:16:00
tags: [PostgreSQL,REPACK,Vacuum,PostgreSQL-19]
categories: [PostgreSQL,Vacuum]
keywords: PostgreSQL 19,REPACK,REPACK CONCURRENTLY,VACUUM FULL,table bloat,pg_repack,膨脹回收
description: "PostgreSQL 19 新增 REPACK (CONCURRENTLY)：大部分時間不擋讀寫、最後換檔短暫獨佔鎖即可回收表膨脹，取代 VACUUM FULL 與 CLUSTER。對照舊工具與限制。"
photos:
    - "/images/og/postgresql-19-repack-concurrently.png"
lang: zh-tw
hreflang:
    zh-TW: /postgresql-19-repack-concurrently/
    en: /postgresql-19-repack-concurrently-en/
---

## 前言

PostgreSQL 用久了，一定會遇到表膨脹（bloat）：資料刪了、更新了，表檔案卻沒有變小。

以前要把空間真正還給作業系統，只有兩條路：`VACUUM FULL` 或 `CLUSTER`，兩者都要拿 `ACCESS EXCLUSIVE` 鎖，等於停機。社群的解法是外部擴充 `pg_repack`，好用，但要另外安裝、還要建觸發器。

PostgreSQL 19（2026-11-19 釋出）把這件事做進核心：新增 `REPACK` 指令，其中 `REPACK (CONCURRENTLY)` 大部分時間不擋讀寫、只在最後換檔時短暫拿 `ACCESS EXCLUSIVE` 鎖，即可重寫整張表、回收膨脹。

這篇把膨脹的來龍去脈、舊工具對照、REPACK 語法與限制整理清楚，並附上可直接跑的驗證 SQL。耗時、WAL 量等實測數字留待 PG19 環境跑完後回填，本文先把方法與判讀方式寫好。官方文件見 [PostgreSQL 19 REPACK](https://www.postgresql.org/docs/19/sql-repack.html)。

## 膨脹怎麼來

PostgreSQL 的 MVCC 讓 UPDATE 和 DELETE 不會立刻刪掉舊版本，而是留下 dead tuple，等待 vacuum 回收。回收細節我在 [Postgresql AutoVacuum 介紹](/postgresql-autovacuum/) 和 [PostgreSQL HOT Update 與 VACUUM](/postgresql-hotupdate-vacuum/) 寫過，這裡只抓結論：

- 一般 `VACUUM` 把 dead tuple 的空間標記為可重用，但**不把空間還給作業系統**，表檔案大小不變。
- 如果表曾經大量刪除或更新，檔案裡可能一半是空洞，之後的循序掃描、備份、快取效率全部跟著付代價。
- 這種「檔案比實際資料大很多」的狀態就是膨脹，需要重寫整張表才能回收。

## 舊工具對照

| 工具 | 還空間給 OS | 鎖 | 備註 |
|---|---|---|---|
| `VACUUM` | 否 | 不鎖讀寫 | 日常維護，autovacuum 自動跑 |
| `VACUUM FULL` | 是 | `ACCESS EXCLUSIVE`，全程停機 | 重寫整表，期間不能讀寫 |
| `CLUSTER` | 是 | `ACCESS EXCLUSIVE`，全程停機 | 重寫並依索引重排 |
| `pg_repack`（擴充） | 是 | 短暫鎖 | 影子表 + 觸發器同步，需另行安裝 |
| `REPACK`（PG19） | 是 | 依模式而定 | 核心內建 |
| `REPACK (CONCURRENTLY)`（PG19） | 是 | 大部分時間不擋讀寫，最後換檔短暫獨佔鎖 | 併發模式，限制見下節 |

## CONCURRENTLY 怎麼追變更：logical decoding，不是觸發器

`REPACK (CONCURRENTLY)` 最值得看的是：舊表還在被寫入時，新檔怎麼保持同步。`pg_repack` 用觸發器把變更記進 log 表；核心 REPACK 改用 logical decoding——就是 logical replication 與 CDC 背後那套機制：

1. 拿 snapshot，把 live tuple 複製到新表檔，同時建新的索引檔。主階段只拿 `SHARE UPDATE EXCLUSIVE`，讀寫照常打在舊檔上。
2. 一個暫時的 logical replication slot 捕捉複製期間對舊表的所有變更。這些變更要等複製完成才能套用，先累積成 backlog（大了會落到暫存檔）。
3. 把捕捉到的變更套用到新檔，接著短暫拿 `ACCESS EXCLUSIVE` 鎖、補套這段時間新進來的變更、換檔、刪舊檔。

這個設計帶來三個後果：

- **Replica identity 不是選配。** Logical decoding 必須能指出每筆捕捉到的 `UPDATE`/`DELETE` 對應哪一列，所以 `CONCURRENTLY` 要求主鍵或 index-based replica identity（細節見下節限制）。
- **不用事先把 `wal_level` 設成 `logical`。** PG19 之前，任何用 logical decoding 的功能都要這個設定加一次重啟；PG19 在第一個 logical slot 建立時自動把 *effective* WAL level 升到 `logical`（可用新的 `effective_wal_level` 觀察），所以預設的 `wal_level = replica` 就夠，只有 `minimal` 仍會擋下 `CONCURRENTLY`。REPACK 另有自己的 slot 池 `max_repack_replication_slots`（預設 5），併發 repack 不會跟你的 replication slot 搶名額。
- **Backlog 是成本中心。** 熱表在重寫期間持續產生變更，全部要 decode 再 replay，slot 存在期間也會擋住 WAL 回收。這是拿掉觸發器的代價：來源表沒有觸發器開銷與 log 表，但 WAL 保留與 decode/replay 工作量跟重寫期間的寫入速率成正比。

這跟我在 [pg-walstream](/pg-walstream-rust-postgresql-wal-streaming/) 與 [pg2any](/pg2any-rust-introduce/) 用的是同一條 logical-decoding 串流——REPACK 等於 PostgreSQL 消費自己的 CDC feed 來讓重寫中的表保持最新。

## REPACK 語法與限制

基本用法：

```sql
-- 一般模式（會鎖表，行為接近 VACUUM FULL）
REPACK repack_demo;

-- 併發模式（不中斷讀寫）
REPACK (CONCURRENTLY) repack_demo;

-- 依索引重排（取代 CLUSTER 的用法）
REPACK repack_demo USING INDEX repack_demo_pkey;
```

使用前要知道的限制（依官方 `sql-repack` 文件）：

- **必須有主鍵或 index-based replica identity**，否則 `CONCURRENTLY` 直接報錯。它靠邏輯解碼（logical decoding）追蹤重寫期間的並發變更，需要能定位每一列；deferrable 主鍵也不行，`REPLICA IDENTITY NOTHING` 也不行。順帶一提，這代表用 `CREATE TABLE AS` 建的無主鍵表跑不了併發模式，實測時要特別注意（下節的 SQL 已避開這個坑）。
- 分割表（父表；個別 partition 可以）、`UNLOGGED` 表、暫存表、materialized view、系統目錄與 TOAST 表不能用 `CONCURRENTLY`；也不能在 transaction block 裡執行。
- 不是完全無鎖：主體用 `SHARE UPDATE EXCLUSIVE` 鎖不擋讀寫，但最後換表與索引檔案時仍要短暫拿 `ACCESS EXCLUSIVE`，並發變更堆得越多，這段可能越久。
- **不是 MVCC-safe**：在 REPACK 開始前就取得 snapshot 的長交易，REPACK 完成後可能看到這張表是空的。跑之前先確認沒有長交易壓著。
- 需要 replication slot（`max_repack_replication_slots`，預設 5，只能在 server 啟動時設定），且 `wal_level` 不能是 `minimal`。
- 重寫期間並發更新或刪除超過約 1.04 億列，指令會失敗；寫入越熱，追蹤與套用變更的成本越高。
- 需要額外磁碟空間暫存新表與新索引，暫時需要接近一份實際資料加索引大小的空間；也會產生大量 WAL，複寫環境要評估 replica 的追趕能力。
- 執行者需要該表的 `MAINTAIN` 權限。進度可用新的 `pg_stat_progress_repack` view 觀察（也涵蓋 `CLUSTER` 與 `VACUUM FULL`）。
- REPACK 不是防 transaction ID wraparound 的工具，那件事還是交給一般 `VACUUM`。

## 驗證方法：製造膨脹再回收（數字待實測）

以下 SQL 可直接在 PG19（Docker `postgres:19` 即可）執行。數字欄位先留空，跑完回填。

```sql
SELECT version();

-- 建表：100 萬列。注意一定要有主鍵，REPACK (CONCURRENTLY)
-- 沒有主鍵或 replica identity index 會直接報錯，
-- 所以不能用 CREATE TABLE AS 草草建表。
CREATE TABLE repack_demo (
    id integer PRIMARY KEY,
    payload text NOT NULL
);
INSERT INTO repack_demo
SELECT g, repeat('x', 200) FROM generate_series(1, 1000000) g;

-- 更新一半，製造 dead tuple 與膨脹
UPDATE repack_demo SET payload = repeat('y', 200) WHERE id % 2 = 0;

-- 膨脹後的表大小
SELECT pg_size_pretty(pg_total_relation_size('repack_demo'));

-- 記錄 WAL 起點（psql 變數，稍後直接算差值）
SELECT pg_current_wal_lsn() AS lsn_before \gset

\timing on
REPACK (CONCURRENTLY, ANALYZE) repack_demo;
\timing off

-- 回收後的表大小與 WAL 產生量
SELECT pg_size_pretty(pg_total_relation_size('repack_demo')) AS size_after,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), :'lsn_before')) AS wal_generated;
```

想看 dead tuple 比例，先建擴充再查：

```sql
CREATE EXTENSION IF NOT EXISTS pgstattuple;
SELECT * FROM pgstattuple('repack_demo');
```

實測要記錄的四個數字：

| 指標 | REPACK 前 | REPACK 後 |
|---|---|---|
| 表大小（pg_total_relation_size） | 待回填 | 待回填 |
| 耗時 | — | 待回填 |
| WAL 產生量（LSN 差） | — | 待回填 |
| 併發寫入是否中斷 | — | 待回填 |

併發驗證的方法：另開一個 session 持續 UPDATE 同一張表，同時跑 `REPACK (CONCURRENTLY)`，確認寫入不被擋、結束後資料一致，並用 `pg_locks` 抽樣觀察鎖的變化；執行進度則查 `pg_stat_progress_repack`。另外值得實測一個官方明講的坑：先開一個交易取得 snapshot 不提交，等 REPACK 跑完再在該交易裡 SELECT，驗證它是否真的看到空表。

## 順帶一提：PG19 其他值得注意的變化

- **pg_plan_advice**：把執行計畫的穩定化做成正式機制，對效能排查很有幫助，排查方法可參考我的 [PostgreSQL 效能排查](/postgresql-performance-troubleshooting-playbook/) 一文。
- **JIT 預設關閉**：升級後查詢效能曲線可能改變，效能基準要重跑。
- **TOAST 預設壓縮改為 lz4**（有編譯支援時）：大欄位的壓縮行為改變，背景原理見 [PostgreSQL Varlena 與 TOAST 深挖](/postgresql-varlena-toast-deep-dive/)。
- **RADIUS 認證移除、md5 密碼警告**：認證設定要檢查。

## 升級檢查清單

1. 確認 JIT 預設關閉對關鍵查詢的影響，重跑效能基準。
2. 檢查認證設定：RADIUS 已移除，md5 密碼會出現警告，規劃改用 SCRAM。
3. 確認 TOAST 壓縮預設改 lz4 後，大欄位表的空間與 CPU 變化。
4. 膨脹表改用 `REPACK (CONCURRENTLY)` 排程回收，取代停機窗口的 `VACUUM FULL`。
5. 保守路線：生產環境等 19.1（預計 2027-02）再升級，先在測試環境驗證。

## 結論

REPACK 是 PostgreSQL 19 最有感的新功能之一：膨脹回收從「要停機或裝擴充」變成核心內建的一條指令。`REPACK (CONCURRENTLY)` 的代價是磁碟暫存、WAL 量與併發追蹤成本，這些都可以用上面的實測方法量化，再決定排程策略。

實測數字回填後，值得再補上與 `pg_repack` 的對照，看看核心實作是否已經能完全取代外部擴充。

English version: [PostgreSQL 19 REPACK: VACUUM FULL Without the Downtime](/postgresql-19-repack-concurrently-en/)

延伸閱讀：[PostgreSQL B-tree 去重與 Index Bloat 深度解析](/postgresql-btree-deduplication-index-bloat-deep-dive/) — REPACK 回收的是表膨脹；index 的半空 page 與 posting list 去重是另一套機制，回收靠 REINDEX CONCURRENTLY，本文拆它的兩次掃描代價。
