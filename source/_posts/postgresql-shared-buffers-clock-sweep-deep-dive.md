---
photos:
    - "/images/og/postgresql-shared-buffers-clock-sweep-deep-dive.png"
title: PostgreSQL Shared Buffers 深度解析：Clock Sweep 如何決定哪一頁被踢出快取？
date: 2026-12-26 09:16:00
tags: [PostgreSQL, Performance, Tuning, Internals]
categories: [PostgreSQL, Performance]
keywords: PostgreSQL,shared_buffers,clock sweep,usage_count,pg_buffercache,pg_stat_io,evictions,reuses,buffer cache,ring buffer,BAS_BULKREAD,effective_cache_size,bgwriter
description: "shared_buffers 不是 LRU：每個 buffer 有 0–5 的 usage_count，clock sweep 逐圈扣分找 victim。本文拆 BufferDesc、pin、dirty victim、ring buffer 與 pg_buffercache/pg_stat_io 判讀，附可重現 SQL。"
lang: zh-tw
---

## 前言：快取命中率 99%，查詢還是慢

調 PostgreSQL 記憶體時，最常聽到的兩句話是「`shared_buffers` 設 RAM 的 25%」和「cache hit ratio 要 99% 以上」。這兩句都沒錯，但都不足以解釋你實際遇到的症狀：

- hit ratio 明明 99%，尖峰時延遲還是抖，`EXPLAIN (ANALYZE, BUFFERS)` 裡出現 `written`。
- 一支報表全表掃描跑完之後，OLTP 查詢集體變慢一陣子，像是熱資料被洗掉了。
- 把 `shared_buffers` 從 25% 加到 60% RAM，不但沒變快，checkpoint 期間還更抖。

這三個症狀的答案都在 buffer manager 的淘汰機制裡：**PostgreSQL 不用 LRU，而是用 clock sweep 加上每個 buffer 一個 0–5 的 `usage_count`**。誰被踢出、踢出時要不要付寫入成本、大掃描為什麼（通常）洗不掉熱資料，都由這套機制決定。理解它，你才知道該量什麼、調什麼，以及什麼時候調大 `shared_buffers` 根本沒用。

dirty page 何時落盤、checkpoint 如何攤平寫入，見 [PostgreSQL Checkpoint 與 Full Page Writes](/postgresql-checkpoint-full-page-writes-wal-amplification/)；page 內部結構見 [postgresql Page 深入淺出](/postgresql-page-deepknow/)；成本參數如何影響 planner 見 [PostgreSQL 成本因子調校](/postgresql-cost-factor-tuning/)；整體排查流程見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)。更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)。

先講結論，後面再證明：

- `usage_count` 上限只有 5，所以「熱」是相對概念：一頁被連續存取到上限，也只比一頁剛被碰過的冷頁多活幾圈 clock sweep。工作集（working set）大於 `shared_buffers` 時，再熱的頁也會被輪流踢出，這是 thrashing，不是參數沒調好。
- 淘汰一個 **dirty** buffer 不是免費的：挑中它的 backend 必須先把頁寫出去（還要先確保對應 WAL 已落盤），才能讀自己的頁。`EXPLAIN` 裡的 `written` 就是這筆帳記在查詢頭上。
- 大型 seq scan、VACUUM、COPY 不走主淘汰路徑，而是用一小圈 **ring buffer** 自我回收，所以它們（通常）洗不掉熱資料；洗得掉的情況也有明確條件，後面會拆。

## 一、BufferDesc：每個 8KB 槽位旁邊的小卡片

`shared_buffers` 是 server 啟動時在 shared memory 裡切好的一塊固定陣列，預設 128MB，只能在啟動時設定（改了要 restart，reload 無效）。陣列的每個槽位放一個 page（通常 8KB），旁邊有一張描述卡 `BufferDesc`，關鍵欄位有三個：

| 欄位 | 意義 |
|---|---|
| tag | 這個槽位現在裝的是哪個 block（relation、fork、block number），用 hash table 查 tag → buffer id |
| pin count（refcount） | 現在有幾個 backend 正在用這一頁；大於 0 時絕不能淘汰 |
| `usage_count` | clock-sweep 存取計數，範圍 0–5（`BM_MAX_USAGE_COUNT`），存取時加一（到頂為止），sweep 經過時減一 |

另外還有 dirty、valid、I/O in progress 等 state flags。Backend 要讀一頁時，先用 tag 查 hash table：命中就 pin 住、`usage_count` 加一、直接用；沒命中就要找一個 victim 槽位，把舊頁趕出去、讀新頁進來。找 victim 的演算法就是 clock sweep，實作在 `src/backend/storage/buffer/freelist.c` 的 `StrategyGetBuffer()`。

注意 pin 與 `usage_count` 是兩件事：pin 是「現在不能動」，`usage_count` 是「最近有多熱」。一頁可以沒人 pin、但 `usage_count = 5`（剛被熱用完），也可以被 pin 住但 `usage_count = 0`（冷頁被一支長查詢握著）。淘汰只看這兩者，完全不看這頁屬於哪張表、是不是 index——buffer manager 對內容是盲的。

## 二、Clock sweep：一根指針、逐圈扣分

Clock sweep 維護一根全域指針（`nextVictimBuffer`），在 buffer 陣列上循環前進。每次需要 victim 時，指針從上次停下的位置繼續走，逐個檢查：

1. 被 pin 住（refcount > 0）→ 跳過。
2. `usage_count > 0` → 減一，跳過，給它「再活一圈」的機會。
3. 未被 pin 且 `usage_count = 0` → 就是它，拿來裝新頁。

這是經典 clock / second-chance 演算法的變體，近似 LRU 但便宜得多：不需要維護全域排序，存取時只需要把計數加一。代價是精度粗糙——`usage_count` 只有 0–5 六個等級，一頁昨天被存取一萬次和一頁剛被存取五次，在計數上完全相同。而且計數只在「有人需要 victim、指針掃過」時才扣，所以一頁能活多久，取決於**其他查詢製造了多少次淘汰壓力**，而不是時間本身。系統閒置時，冷頁可以躺在快取裡很久；尖峰時，指針轉得飛快，`usage_count = 5` 的熱頁如果幾秒內沒被再碰，也會被扣到 0 並踢出。

這直接推導出 thrashing 的形狀：當常駐工作集略大於 `shared_buffers`，每一輪存取都會把上一輪的頁踢出去，hit ratio 崩塌，而且所有 backend 都在幫忙淘汰、寫 dirty 頁。解法不是把 `shared_buffers` 再加一點點硬撐，而是承認工作集放不下：縮小工作集（index、partition、冷熱分離）、接受 OS page cache 承接（下一節），或真的加 RAM。加到超過工作集就停——多出來的部分沒有邊際效益。

## 三、Dirty victim：淘汰為什麼會記在查詢頭上

Victim 如果是 clean 的，趕走它零成本，槽位直接重用。如果是 dirty 的——被改過、還沒寫回 data file——挑中它的 backend 必須先把這一頁寫出去，而且寫 data page 之前要先確保描述這次修改的 WAL 已經落盤（WAL-before-data 規則，頁面 header 的 LSN 決定要 flush 到哪）。這段等待就記在這個倒楣查詢的延遲裡，`EXPLAIN (ANALYZE, BUFFERS)` 會把它算進 `written`（這個查詢親自寫出的 buffer 數）。

PostgreSQL 有兩個背景程序在避免這件事：

- **bgwriter**：週期性地看 clock 指針前方，把「即將被淘汰、又是 dirty」的頁提前寫出，讓前景 backend 拿到的是 clean victim。
- **checkpointer**：checkpoint 時把所有 dirty 頁寫出並 fsync，節奏由 `checkpoint_completion_target` 攤平（細節見 checkpoint 文）。

所以尖峰延遲抖動的一個常見成因是：寫入量大到 bgwriter 跟不上、checkpoint 又太稀疏，前景查詢頻繁撞上 dirty victim。判讀工具是 `pg_stat_io`（PostgreSQL 16+）的 `evictions` 與各 backend type 的 `writes`，以及 `pg_stat_bgwriter` / `pg_stat_checkpointer` 裡「誰寫了多少 buffer」的分工——如果 client backend 親自寫的比例持續偏高，槓桿在 checkpoint 間距與 bgwriter 設定，而不是再加 `shared_buffers`（加了只會讓 dirty 頁累積更多、checkpoint 一次寫更多）。

## 四、Ring buffer：大掃描為什麼洗不掉熱資料（以及何時會）

一支掃 100GB 的 seq scan，如果走主淘汰路徑，每讀一頁就踢一頁熱資料，掃完之後快取裡全是再也不會用的報表頁。PostgreSQL 用 Buffer Access Strategy（BAS）避免這件事：特定操作拿到一小圈專屬的 ring buffer，在圈內自我回收，不去動主快取的熱頁：

| 策略 | 典型用途 | ring 大小 |
|---|---|---|
| `BAS_BULKREAD` | 大型 seq scan（估計大小超過 `shared_buffers` 的 1/4 時啟用） | 傳統 256KB，PG18 的 AIO 路徑會放大 |
| `BAS_BULKWRITE` | COPY、CREATE TABLE AS 等大量寫入 | 16MB |
| `BAS_VACUUM` | VACUUM / ANALYZE | 由 `vacuum_buffer_usage_limit` 控制（PG16 預設 256KB，PG17 起預設 2MB；設 0 表示不限制） |

在 `pg_stat_io` 裡，這三種操作分別記在 `bulkread`、`bulkwrite`、`vacuum` context；`reuses` 欄位數的是 ring 內 buffer 被回收重用的次數——`reuses` 高是 ring 在正常工作，不是異常。相對地，`normal` context 的 `evictions` 持續偏高，才是主快取壓力過大的訊號。

但 ring 有兩個失效邊界，值得知道：

1. **門檻以下的中型掃描不啟用 ring。** 估計大小不超過 `shared_buffers` 1/4 的 seq scan 走主路徑；如果你的 `shared_buffers` 很大、報表表「剛好」在門檻以下，它照樣洗快取。`shared_buffers` 調大反而可能讓更多掃描落入這個區間。
2. **掃描同時大量改頁時 ring 會退化。** 如果 ring 裡的頁被改成 dirty 且需要 WAL flush 才能重用，buffer manager 會把該 buffer 從 ring 剔除、改去主快取拿新的——bulk UPDATE/DELETE 掃描就是這種形狀，ring 形同虛設。PG18 預設開啟 data checksums 後，hint bit 更新也會讓「純讀取」掃描把頁弄 dirty，同樣可能觸發這個退化（hint bits 與 checksums 的機制見 checkpoint 文第四節）。

## 五、雙層快取與 effective_cache_size 的真實身分

PostgreSQL 讀檔走 OS，所以一頁可以同時存在兩份：一份在 `shared_buffers`，一份在 OS page cache。這種 double buffering 是刻意的取捨——PostgreSQL 不想自己管理全部 RAM，OS cache 承接的部分雖然要多一次 copy、且淘汰策略不受 PostgreSQL 控制，但讓 `shared_buffers` 不需要涵蓋全部工作集。這就是官方文件建議 `shared_buffers` 以 RAM 的 25% 為起點、且「超過 40% 通常不會比更小的值更好」的原因：多給 PostgreSQL 的每一 GB，都是從 OS cache 搶來的，而被踢出 `shared_buffers` 的頁往往還在 OS cache 裡，`read` 不等於真的讀磁碟。

順帶釐清一個常見誤會：`effective_cache_size` **不配置任何記憶體**，它只是告訴 planner「`shared_buffers` 加 OS cache 大約能裝多少」，影響 index scan 與 seq scan 的成本估計。把它調大不會讓快取變大，只會讓 planner 更相信「頁應該在快取裡」。`shared_buffers` 改了要 restart，`effective_cache_size` 隨時可改——這個差別本身就說明了兩者的身分。

Hit ratio 也要這樣讀：`pg_stat_database` 的 `blks_read` 只表示「不在 `shared_buffers` 裡」，不表示讀了實體磁碟。99% 的 hit ratio 配上 OS cache 全命中，實際磁碟 I/O 可能接近零；反過來 99% 也可能掩蓋那 1% 全是尖峰時的 dirty victim 寫入。Hit ratio 是起點，不是結論。

## 六、可重現驗證：看 usage_count 分布與 evictions

以下 SQL 在 PostgreSQL 16+ 可跑（`pg_buffercache` 需安裝 extension；`pg_buffercache_summary()` 與 `pg_buffercache_usage_counts()` 為 PG16+）。數字請在你的環境實測，本文不預填 benchmark 結果（TBD）。

```sql
CREATE EXTENSION IF NOT EXISTS pg_buffercache;

-- 快取整體形狀：用了多少、dirty 多少、平均 usage_count
SELECT * FROM pg_buffercache_summary();

-- usage_count 分布：大量 buffer 擠在 0，代表淘汰壓力高、頁活不久
SELECT * FROM pg_buffercache_usage_counts() ORDER BY usage_count;

-- 誰佔據快取（只看當前 database 的 heap fork）
SELECT c.relname, count(*) AS buffers,
       count(*) FILTER (WHERE b.isdirty) AS dirty_buffers,
       round(avg(b.usagecount), 2) AS avg_usagecount
FROM pg_buffercache b
JOIN pg_class c ON b.relfilenode = pg_relation_filenode(c.oid)
WHERE b.reldatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND b.relforknumber = 0
GROUP BY c.relname
ORDER BY buffers DESC
LIMIT 20;
```

注意 `pg_buffercache` view 不拿 buffer manager 的鎖，結果是「每個 buffer 自洽、但整體不是同一瞬間」的快照，適合看形狀、不適合做精確對帳；而且它每個 buffer 一列，`shared_buffers` 很大時查詢本身有成本，不要在尖峰時高頻率跑。

```sql
-- pg_stat_io：normal 的 evictions vs ring 的 reuses（累計值，要做差分）
SELECT backend_type, object, context, reads, writes, hits, evictions, reuses
FROM pg_stat_io
WHERE reads > 0 OR writes > 0 OR hits > 0 OR evictions > 0 OR reuses > 0
ORDER BY backend_type, object, context;

-- hit ratio 差分（不要看自 reset 以來的累計值）
SELECT datname,
       round(100.0 * blks_hit / nullif(blks_hit + blks_read, 0), 2) AS hit_pct_cumulative
FROM pg_stat_database
WHERE datname = current_database();
```

驗證 ring 行為的最小實驗（請在測試 cluster 做，不要在生產環境跑 `CHECKPOINT` 或灌資料）：

```sql
-- 建一張明顯大於 shared_buffers/4 的表（依你的設定調整列數）
CREATE TABLE ring_demo AS
SELECT g AS id, md5(g::text) AS payload
FROM generate_series(1, 2000000) AS g;

-- 掃描前後各看一次 pg_stat_io 的 bulkread 列，reuses 應大幅增加
SELECT sum(reads) AS bulkread_reads, sum(reuses) AS bulkread_reuses,
       sum(evictions) AS bulkread_evictions
FROM pg_stat_io WHERE context = 'bulkread';

SELECT count(*) FROM ring_demo;  -- 強制 seq scan 讀完整表

SELECT sum(reads) AS bulkread_reads, sum(reuses) AS bulkread_reuses,
       sum(evictions) AS bulkread_evictions
FROM pg_stat_io WHERE context = 'bulkread';
```

預期形狀：`reads` 與 `reuses` 同步大漲，`evictions` 只小幅增加（ring 建立時從主快取借走的那幾十個 buffer）。如果 `evictions` 跟著 `reads` 一起漲，代表 ring 沒有生效或已退化——先檢查表大小是否真的超過 `shared_buffers` 的 1/4，再檢查掃描是否同時在改頁（hint bits / checksums）。

## 七、實務檢查清單

- [ ] 先量工作集再談比例：用 `pg_buffercache` 看常駐的是誰、`usage_count` 分布長什麼樣，而不是直接套 25%。
- [ ] `shared_buffers` 以 RAM 25% 為起點；超過 40% 前先證明 OS cache 沒有被餓死，並同步檢視 `max_wal_size`（官方文件提醒：`shared_buffers` 加大通常需要對應加大 `max_wal_size` 來攤平寫入）。
- [ ] 延遲抖動先看 `EXPLAIN (ANALYZE, BUFFERS)` 的 `written` 與 `pg_stat_io` 的 `normal` context `evictions` 差分，確認是不是 dirty victim 記在查詢頭上，再決定調 checkpoint / bgwriter 還是加記憶體。
- [ ] 報表掃描洗快取時，先確認它有沒有走 ring：表大小 vs `shared_buffers`/4、`pg_stat_io` 的 `bulkread` `reuses` 是否有在漲。
- [ ] VACUUM 洗快取時檢查 `vacuum_buffer_usage_limit` 是否被設成 0（不限制）；需要加速單次 VACUUM 用 `VACUUM (BUFFER_USAGE_LIMIT '...')` 局部放大，不要全域放開。
- [ ] `effective_cache_size` 只影響 planner 估計，設定值應反映 `shared_buffers` + OS cache 的總量，不要把它當第二個快取來調。
- [ ] 所有累計統計（hit ratio、`pg_stat_io`）都做時間窗差分再判讀，自 reset 以來的累計值會掩蓋現在的問題。

## 參考資料

- [PostgreSQL 文件：Resource Consumption（shared_buffers / vacuum_buffer_usage_limit）](https://www.postgresql.org/docs/16/runtime-config-resource.html)
- [PostgreSQL 文件：pg_buffercache](https://www.postgresql.org/docs/18/pgbuffercache.html)
- 原始碼：`src/backend/storage/buffer/freelist.c`（clock sweep 與 ring 策略）、`src/backend/storage/buffer/README`（buffer manager 設計說明）
