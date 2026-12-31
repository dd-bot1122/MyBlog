---
photos:
    - "/images/og/postgresql-2026-year-end-internals-retrospective.png"
title: 2026 年末回顧：12 天寫完一條 PostgreSQL Internals 主線，從 REPACK 到 Lock Manager
date: 2026-12-31 08:30:00
tags: [PostgreSQL, Internals, Performance, Retrospective]
categories: [PostgreSQL, Internals]
keywords: PostgreSQL,internals,REPACK,pgvector,TOAST,replication slot,XID wraparound,visibility map,checkpoint,shared buffers,snapshot,B-tree,planner statistics,lock manager,年末回顧
description: "12/19 到 12/30 連續 12 篇 PostgreSQL 深度文，從 REPACK、pgvector TOAST 一路寫到 Lock Manager。本文把這條主線串成一張診斷地圖，整理公開搜尋的收錄觀察（非流量數據），並記錄還沒完成的事。"
lang: zh-tw
---

## 前言：兩週前，這個 blog 決定換一種寫法

12 月 17 日，我開始認真衝這個 blog 的人氣與 SEO。盤點完之後結論有點尷尬：技術底子其實不差——canonical、JSON-LD、sitemap、Atom feed、llms.txt 都有；真正的瓶頸是**主題太分散、深度文彼此之間沒有連成線、也沒有穩定的更新節奏**。搜尋引擎和讀者都看不出這個站到底「專精什麼」。

於是接下來兩週做了三件事：把文章收斂到三個 topic hub（[PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)、[PostgreSQL WAL, Logical Replication and CDC](/topics/postgresql-wal-replication-cdc/)、[Building PostgreSQL Extensions in Rust with pgrx](/topics/rust-pgrx-extensions/)）；每天寫一篇機制層級的深度文；每篇都補上 og 圖、llms.txt 登記與入站內連，讓新文一上線就接進既有的網裡，而不是孤島。

這篇是年末回顧：把 12 月 19 日到 30 日的 12 篇深度文串起來，講清楚它們為什麼是這個順序、共同主線是什麼、公開搜尋觀察到什麼、以及哪些事還沒做完。

先講清楚證據邊界：**本站沒有接 Search Console / Analytics**，所以本文所有「排名」都是公開搜尋查詢的觀察（查特定關鍵字時本站出現在第幾位），不是流量、曝光或點擊數據。公開查詢查不到也不等於沒收錄，只能當弱證據看。

## 一、12 篇的主線：空間 → 讀取 → WAL → 可見性 → 決策

這 12 篇表面上是 12 個主題，實際上是一條診斷鏈。線上 PostgreSQL 的問題翻來覆去就五類：空間爆了、讀取變慢、WAL 塞爆、可見性卡住、planner 選錯路——外加最後一類，鎖把大家排成一列。

| 日期 | 文章 | 回答的問題 |
|---|---|---|
| 12/19 | [PostgreSQL 19 REPACK：不用停機回收表膨脹，代價是什麼？](/postgresql-19-repack-concurrently/) | 表膨脹能不能不停機回收？代價是 WAL 與短暫的 ACCESS EXCLUSIVE |
| 12/20 | [pgvector × TOAST：向量被 TOAST 推走的成本、halfvec 與 HNSW](/pgvector-toast-halfvec-hnsw/) | 向量查詢慢，先別怪 HNSW，先看向量是不是被 TOAST 推到線外 |
| 12/21 | [PostgreSQL 18 深度解析：非同步 I/O（AIO）與 B-tree Skip Scan](/postgresql-18-async-io-skip-scan-deep-dive/) | PG18 的讀取路徑改了什麼：AIO 批次預取、skip scan 用在低基數前導欄 |
| 12/22 | [PostgreSQL Replication Slot 深度解析：為什麼 pg_wal 塞爆磁碟、VACUUM 也跟著停下來](/postgresql-replication-slot-wal-retention-deep-dive/) | 一個沒人消費的 slot 如何同時釘住 WAL 保留與 xmin horizon |
| 12/23 | [PostgreSQL XID Wraparound 深度解析：為什麼 VACUUM 要 freeze](/postgresql-xid-wraparound-freeze-deep-dive/) | 32-bit XID 的回繞風險、freeze 的判讀與 `age(datfrozenxid)` |
| 12/24 | [PostgreSQL Index Only Scan 為什麼還在讀 Heap？Visibility Map 與 Heap Fetches](/postgresql-visibility-map-index-only-scan-heap-fetches/) | index only scan 的 heap fetches 不是 bug，是 VM 的 all-visible bit 沒立起來 |
| 12/25 | [PostgreSQL Checkpoint 與 Full Page Writes：為什麼改一列，WAL 卻寫了 8KB？](/postgresql-checkpoint-full-page-writes-wal-amplification/) | checkpoint 之後第一次改頁要寫整頁，WAL 放大由「碰到幾個不同 page」決定 |
| 12/26 | [PostgreSQL Shared Buffers 深度解析：Clock Sweep 如何決定哪一頁被踢出快取？](/postgresql-shared-buffers-clock-sweep-deep-dive/) | usage_count 與 clock sweep 如何淘汰頁面，dirty victim 的成本記在誰頭上 |
| 12/27 | [PostgreSQL Snapshot 與 xmin Horizon 深度解析：為什麼一個 idle in transaction 擋住全庫 VACUUM？](/postgresql-snapshot-xmin-horizon-deep-dive/) | snapshot 三元組與四類 horizon 釘子——前面好幾篇的共同根源 |
| 12/28 | [PostgreSQL B-tree 去重與 Index Bloat 深度解析](/postgresql-btree-deduplication-index-bloat-deep-dive/) | posting list、bottom-up deletion，以及 INCLUDE 欄位為什麼永遠不能去重 |
| 12/29 | [PostgreSQL Planner 統計資訊深度解析：ANALYZE 如何用 MCV 與 histogram 決定你的執行計畫](/postgresql-planner-statistics-analyze-mcv-histogram-deep-dive/) | planner 的眼睛：抽樣、MCV、histogram、extended statistics 的邊界 |
| 12/30 | [PostgreSQL Lock Manager 深度解析：為什麼一個 ALTER TABLE 讓全站查詢排隊](/postgresql-lock-manager-deadlock-pg-locks-deep-dive/) | wait queue 的公平性如何把一支 DDL 放大成全站 convoy，deadlock 犧牲誰 |

寫到 Snapshot 那篇時，共同主線變得很清楚：**多數「慢」和「爆」，最後都回到兩個問題——xmin horizon 被誰釘住、熱頁被誰洗掉。** Replication slot 釘 horizon、idle in transaction 釘 horizon、XID freeze 是 horizon 的另一面、Visibility Map 的 bit 立不起來也是因為還有舊 snapshot 在看。把這條線看懂，前面幾篇就不再是孤立的知識點，而是一張「症狀 → 先查哪一層」的地圖。

## 二、寫法上的堅持：機制、可重現、講代價

這 12 篇共用同一套寫法，也是這個站接下來會繼續用的標準：

- **從症狀切入，不從定義切入**：先講線上會看到什麼（pg_wal 塞爆、SELECT 全部排隊、index only scan 還在讀 heap），再拆機制。
- **拆到資料結構層級**：BufferDesc 的 usage_count、snapshot 的 xmin/xmax/xip、posting list 的形狀——看懂結構，行為就可預測。
- **附可重現的 SQL**：雙 session 製造 idle in transaction、三 session 製造 lock convoy、`EXPLAIN (ANALYZE, WAL)` 量 FPI。讀者能在自己的環境驗證，而不是只能相信作者。
- **不編造 benchmark**：沒實測的數字就留白並附可跑的腳本。深度文的可信度來自可驗證，不是來自數字看起來很精確。
- **每篇講清代價與限制**：REPACK 要主鍵、不是 MVCC-safe；extended statistics 不用於 join 估計；ring buffer 在什麼條件下退化。只講好處的文章是廣告，不是筆記。

## 三、公開搜尋觀察到了什麼（不是流量數據）

再次強調：以下全部是公開搜尋查詢的觀察，沒有 Search Console 就沒有曝光與點擊數字，這裡不假裝有。

- **中文長尾收錄很快**：多數新文上線約一天內就在 site: 查詢與中文一般查詢浮現，Snapshot、Shared Buffers、Visibility Map、Planner、B-tree 等都曾在中文一般查詢登頂或進前二。12 月 30 日彙報時，共有 8 篇文章在各自的公開查詢登頂第 1。
- **英文長尾被驗證**：pgvector、PG18、pgrx calling convention、pg_dbmigrator 的英文文都在英文一般查詢登頂。這改變了後續策略——英文泛內核主題（Checkpoint、VM、Snapshot 的直譯）競爭已經很密集，直譯是排名戰；英文的槓桿在專案文與源碼層差異化角度，不在把中文文逐字翻過去。
- **中英雙版互為犄角**：pgvector、XID、REPACK 的中英雙版曾同時包辦同一查詢的前二名。雙版不是重複內容，是兩個語言市場各占一個位置。
- **也有沒浮現的**：replication slot 雙版、REPACK 英文版、pgtuner_mcp 英文版在一般查詢仍未進前列。查不到是弱證據，不代表沒收錄；能做的槓桿是推廣與外部連結，不是繼續堆內連。

站內結構的變化是可數的：三個 topic hub 目前是 8 / 7 / 24 篇，internals hub 在兩週內累積到 24 篇，主題集中度明顯提高。llms.txt 的 Key Articles 登記缺口已清零，每篇新文上線當天就登記。

## 四、還沒完成的事

誠實清單，這些都還在等，不假裝已經達成：

- **Planet PostgreSQL syndication 尚未開始**：申請已送出，feed 已整理成全英文、第一篇會是 pgvector 英文文，只等核准。開始的那天會在這裡補記。
- **awesome-postgres 的 pg-walstream 條目（PR #728）還在等維護者 review**：佇列積壓，不是被拒，不催促。
- **推廣稿還沒發**：replication slot、XID、VM、Checkpoint、Shared Buffers、Snapshot 的推廣稿都備好了但尚未發佈；發佈節奏由我決定，不自動洗版。
- **沒有流量量測**：這是目前最大的盲點。公開查詢只能看排名位置，看不到曝光、點擊與讀者從哪來。接上 Search Console 是明年第一件該做的事，在那之前所有「成長」宣稱都只能停在收錄與排名層級。

## 五、明年怎麼走

方向不變，節奏微調：

1. **深度文繼續，但選題往源碼層差異化走**：泛主題的英文市場已飽和，中文長尾與專案文才是這個站的位置。
2. **先接量測，再談成長**：Search Console 接上之後，才能知道哪些查詢真的帶來讀者，選題才有回饋迴路。
3. **分發補上**：Planet 核准後英文文會自動 syndication；推廣稿分批發，不一次倒完。
4. **維護舊文跟新文同等重要**：這兩週順手修了好幾篇舊文的過時版本資訊（pg-walstream、pg2any、redis_fdw_rs 等）。舊文排名還在，內容過時就是在消耗信任。

最後謝謝這兩週有讀這些文章的人。12 篇的完整列表在上面的表格，每篇都附可重現的 SQL——如果哪篇的實驗在你的環境跑出不同結果，歡迎指正，那正是寫可重現實驗的意義。

祝跨年愉快，明天起繼續。
