---
photos:
    - "/images/og/postgresql-logical-decoding-reorder-buffer-snapbuild-deep-dive.png"
title: PostgreSQL Logical Decoding 深度解析：WAL 明明是物理紀錄，CDC 事件是怎麼被「重組」出來的？
date: 2026-12-31 09:16:00
tags: [PostgreSQL, Logical-Decoding, CDC, WAL, Replication, Internals]
categories: [PostgreSQL, WAL]
keywords: PostgreSQL,logical decoding,ReorderBuffer,SnapBuild,catalog snapshot,pgoutput,test_decoding,logical_decoding_work_mem,streaming,replica identity,CDC,pg_stat_replication_slots
description: "WAL 裡是交錯寫入的物理紀錄，consumer 拿到的卻是依 commit 順序排列的 row 事件。本文拆 decode.c、ReorderBuffer 與 SnapBuild 三個模組如何重組交易、還原歷史 catalog、處理大交易 spill 與 streaming，附 test_decoding 可重現實驗。"
lang: zh-tw
---

## 前言：兩個交易交錯寫 WAL，事件卻不交錯

CDC consumer 看到的世界很乾淨：`BEGIN → INSERT → UPDATE → COMMIT`，一個交易接一個交易，順序就是 commit 的順序。但 WAL 裡的現實完全不是這樣：十個 backend 同時寫，紀錄依「寫入時間」交錯排列，一個長交易的變更散落在幾百 MB 的 WAL 裡，中間還夾著 `ALTER TABLE` 改了 schema、TOAST 把大欄位切成 chunk 分段寫入。從這鍋物理紀錄裡還原出乾淨的邏輯事件，就是 logical decoding 在做的事。

站內的 [PostgreSQL Replication Slot 深度解析](/postgresql-replication-slot-wal-retention-deep-dive/) 講了 slot 如何釘住 WAL 與 `catalog_xmin`；[Checkpoint 與 Full Page Writes](/postgresql-checkpoint-full-page-writes-wal-amplification/) 講 WAL 在產生側如何放大。本文補中間這段：**WAL 被讀出來之後、變成事件之前**，發生了什麼事。這也是 [pg-walstream](/pg-walstream-rust-postgresql-wal-streaming/) 這類 CDC 工具在 protocol 另一端接到的東西的來源。

先講結論：

- **Logical decoding 是三個模組的流水線**：`decode.c` 分派 WAL record、`reorderbuffer.c` 把交錯的變更依交易重組、`snapbuild.c` 維護歷史 catalog snapshot 讓舊紀錄能用當時的 schema 解讀。Output plugin（`pgoutput`、`test_decoding`）只負責最後的序列化格式。
- **事件順序是 commit 順序，不是寫入順序**：ReorderBuffer 把每個交易的變更先扣住，看到 commit record 才整包送出；abort 的交易永遠不會出現。這是 CDC 能保證交易原子性的根本原因，也是大交易延遲的來源。
- **大交易有兩條逃生路**：超過 `logical_decoding_work_mem`（預設 64MB）時把變更 spill 到磁碟，或在 PG14+ 用 streaming 把未 commit 的變更先送給 consumer。前者用 I/O 換記憶體，後者把「可能 abort」的風險轉移給 consumer。
- **解碼成本在 publisher 上，且是單執行緒的**：每個 slot 一個 walsender，它要掃過整個 cluster 的 WAL（slot 綁的是單一 database，但 WAL 是全 cluster 共用的），publication 過濾發生在解碼之後。CDC lag 不一定是 consumer 慢，也可能是解碼本身跟不上。

## 一、為什麼需要重組：WAL 的寫入順序 ≠ 交易順序

WAL 是 append-only 的物理日誌，紀錄的是「哪個 page 的哪個 offset 改了什麼」，不是「哪一列變成什麼」。三個落差決定了 logical decoding 的全部工作量：

1. **交錯**：並行交易的紀錄依寫入時刻交錯。交易 A 先寫了 100 列、交易 B 後開始但先 commit，WAL 裡是 A、B、A、B……，consumer 卻必須先收到完整的 B、再收到完整的 A。
2. **物理 vs 邏輯**：heap insert/update/delete 的 WAL record 帶的是 tuple 的物理映像。要還原成「欄位名 = 值」，需要知道該表在**當時**的 schema——而 schema 可能在交易進行中被 DDL 改過。
3. **不完整**：TOAST 大值被切成 chunk 分別寫入；subtransaction（savepoint）的變更要等父交易 commit 才算數；speculative insertion（`INSERT ... ON CONFLICT`）的 tuple 可能被取消。這些都要在重組時拼回去或丟掉。

前提條件是 `wal_level = logical`：它讓 WAL 多記錄解碼需要的資訊（例如 catalog 變更的追蹤、UPDATE/DELETE 的舊列識別資訊，見第四節的 replica identity）。這個參數只能在 server 啟動時設定，所以「臨時想開 CDC」通常意味著一次重啟規劃——這是架構決策，不是開關。

## 二、流水線三模組：decode、reorder、snapbuild

原始碼在 `src/backend/replication/logical/`，分工非常乾淨：

| 模組 | 職責 | 關鍵狀態 |
|---|---|---|
| `decode.c` | 逐筆讀 WAL record，依 resource manager 分派：heap 變更給 ReorderBuffer、catalog 相關紀錄給 SnapBuild、commit/abort 觸發結算 | 目前讀到的 LSN |
| `reorderbuffer.c` | 依 XID 收集變更、拼 TOAST、合併 subtransaction，commit 時依序呼叫 output plugin | 每個進行中交易的變更佇列 |
| `snapbuild.c` | 從 WAL 重建「歷史 catalog snapshot」，讓每個變更能用它發生當下的 schema 解讀 | running transactions、catalog xmin |

幾個機制細節決定了行為邊界：

- **Subtransaction 用 heap 合併**：savepoint 的變更先掛在子交易底下，父交易 commit 時，ReorderBuffer 用一個以 LSN 為鍵的 binary heap 把各子交易的變更流依原始順序合併。所以 consumer 看到的是單一平坦的交易，savepoint 的存在被完全抹除；rollback to savepoint 的部分則直接丟棄。
- **TOAST 在這裡重組**：大欄位的 chunk 依序收集、拼回完整值才送出。反過來說，[Varlena 與 TOAST 深挖](/postgresql-varlena-toast-deep-dive/) 裡的儲存成本，在 CDC 路徑上會再付一次解碼與傳輸成本——`REPLICA IDENTITY FULL` 加上大 TOAST 欄位，是 WAL 量與解碼成本的雙重放大器。
- **Output plugin 是 callback 介面**：`begin_cb`、`change_cb`、`commit_cb`（以及 streaming / two-phase 的延伸 callback）。`pgoutput` 把它編成二進位 protocol 給原生 logical replication；`test_decoding`（contrib 模組）輸出人類可讀文字，適合實驗與除錯，但格式不是穩定介面，不要拿它當生產 consumer 的解析目標。

## 三、SnapBuild：為什麼解碼需要「歷史的」catalog

這是最容易被低估的一塊。假設交易 A 在 10:00 寫入一列（當時表有 3 個欄位），10:01 有人 `ALTER TABLE ADD COLUMN`，A 在 10:02 才 commit。解碼器讀到 A 的 insert record 時，「現在的」catalog 已經是 4 個欄位了；用現在的 schema 去解舊 tuple，欄位對位就會錯。

SnapBuild 的解法是維護一份隨 WAL 推進的歷史 catalog 視圖：它追蹤 running transactions 的集合，知道哪些 catalog 變更在某個 LSN 時點「可見」，並為每個交易準備它開始當下的 catalog snapshot。兩個實務後果：

1. **`catalog_xmin` 被釘住**：slot 的 `catalog_xmin` 就是 SnapBuild 還需要回溯到的最舊 catalog 版本，VACUUM 不能回收比它新的 catalog 死列（見 Replication Slot 篇）。一個落後的 consumer 擋的不只是 WAL 回收，還有 catalog 的清理。
2. **Slot 建立要等 consistent point**：新 slot 不能從任意 LSN 開始解碼，必須等到 SnapBuild 能建立完整一致 snapshot 的位置，並可匯出 snapshot 讓 consumer 先做初始資料同步、再接續串流。這就是為什麼建立 logical slot 有時會「等一下」，以及為什麼初始同步與串流之間不會漏資料——兩者用同一個 snapshot 對齊。

DDL 本身不會被複寫成事件（logical decoding 只送 row 變更與 truncate 等資料變更），但 DDL 的 catalog 變更會被 SnapBuild 吸收，讓後續變更用新 schema 解讀。Consumer 端的 schema 演進要自己處理：`pgoutput` 會在表結構改變後重送 relation 訊息，consumer 必須能接受欄位增減，而不是假設 schema 永遠不變。

## 四、舊列長什麼樣：replica identity 決定 WAL 寫多少

INSERT 的新列永遠完整；UPDATE/DELETE 的**舊列**要送多少，由表的 replica identity 決定，而這直接影響 WAL 產生量：

| 設定 | 舊列內容 | 代價 |
|---|---|---|
| `DEFAULT`（預設） | 有 primary key 時只記 PK 欄位；無 PK 時不記舊列識別資訊 | WAL 最省；無 PK 的表在 subscriber 端可能找不到要更新/刪除的列 |
| `FULL` | 整列舊值 | WAL 與解碼成本最高，TOAST 大欄位每次 update 都全量進 WAL |
| `INDEX` | 指定 unique index 的欄位 | 折衷；index 必須是 unique、非 partial 等條件 |
| `NOTHING` | 不記 | 只適合不需要 update/delete 定位的場景 |

實務推論：CDC 目標表沒有 primary key 又用預設值，是最常見的「事件到了但套用不了」根源；反之，全表 `FULL` 是最常見的 WAL 暴漲根源。正確做法是逐表評估：有 PK 用預設、需要舊值做稽核或下游 merge 的表才開 `FULL`，並接受它的 WAL 成本。

## 五、大交易：spill 與 streaming 的取捨

ReorderBuffer 扣住未 commit 交易的全部變更，記憶體用量由 `logical_decoding_work_mem`（預設 64MB，per decoding connection）封頂。超過時，解碼器挑**目前佔記憶體最大的交易**處理，有兩條路：

- **Spill（預設行為）**：把該交易的已解碼變更序列化寫到 slot 目錄下的檔案，commit 時再讀回來送出。正確性不變，代價是 publisher 磁碟 I/O 與 commit 後的延遲尖峰——一個跑了十分鐘的批次交易，commit 後 consumer 還要等它把 spill 檔案讀完、整包送完。
- **Streaming（PG14+，subscription 的 `streaming` 選項）**：把未 commit 的變更先串流給 subscriber 暫存，commit 時才正式套用。延遲與 publisher 記憶體壓力都下降，但 consumer 必須能處理「串到一半 abort」的情況（stream abort 訊息），下游是自寫 CDC 時這是必須實作的狀態機，不是可選功能。

Two-phase commit 是同一主題的延伸：slot 建立時開啟 `two_phase` 選項後，prepared transaction 會在 prepare 時就解碼送出（`prepare_cb`），之後 `COMMIT PREPARED` 再送結算訊息。需要跨系統原子性的 CDC 才用得到，一般場景不要為了「好像比較完整」而開啟——它讓 consumer 的狀態機複雜一截。

觀測工具是 PG14+ 的 `pg_stat_replication_slots`：

```sql
SELECT slot_name,
       spill_txns, spill_count, pg_size_pretty(spill_bytes)  AS spilled,
       stream_txns, stream_count, pg_size_pretty(stream_bytes) AS streamed,
       total_txns, pg_size_pretty(total_bytes) AS decoded,
       stats_reset
FROM pg_stat_replication_slots
ORDER BY spill_bytes DESC;
```

判讀方式：計數器是自 `stats_reset` 以來的累計值，要看兩次取樣的**增量**。`spill_bytes` 持續成長代表大交易在 publisher 上反覆寫讀磁碟，處置順序由便宜到貴：把批次工作拆成小交易、調高 `logical_decoding_work_mem`（每個 walsender 一份，slot 不多時可以給得比 `work_mem` 大方）、或啟用 streaming。注意調高 work_mem 只是把 spill 門檻往後推，交易本身的延遲（commit 前 consumer 什麼都看不到）在非 streaming 模式下不變。

## 六、可重現實驗：用 test_decoding 看 commit 順序與 rollback 消失

前提：測試實例設 `wal_level = logical` 並重啟，`test_decoding` 模組可用。以下不附實測輸出，LSN 與 XID 以你的環境為準。

```sql
CREATE TABLE cdc_demo (id int PRIMARY KEY, val text);
SELECT pg_create_logical_replication_slot('demo_slot', 'test_decoding');
```

兩個 session 交錯操作（A 先寫、B 後寫但先 commit，另加一個 rollback）：

```sql
-- Session A
BEGIN;
INSERT INTO cdc_demo VALUES (1, 'from A');

-- Session B
BEGIN;
INSERT INTO cdc_demo VALUES (2, 'from B');
COMMIT;

-- Session A
INSERT INTO cdc_demo VALUES (3, 'also A');
COMMIT;

-- Session B：這個交易不該出現在事件流裡
BEGIN;
INSERT INTO cdc_demo VALUES (4, 'rolled back');
ROLLBACK;
```

讀取事件（`peek` 不消費、可重複讀；`get` 會推進 slot，讀過就沒了）：

```sql
SELECT lsn, xid, data
FROM pg_logical_slot_peek_changes('demo_slot', NULL, NULL);
```

預期觀察：B 的交易整包出現在 A 之前（commit 順序，不是寫入順序）；A 的兩列在同一個 `BEGIN...COMMIT` 區塊內；rollback 的 id=4 不存在。接著驗證 replica identity 的效果：

```sql
UPDATE cdc_demo SET val = 'updated' WHERE id = 1;
DELETE FROM cdc_demo WHERE id = 2;
SELECT data FROM pg_logical_slot_get_changes('demo_slot', NULL, NULL);
-- 預設 replica identity：DELETE 只帶 id；UPDATE 帶新列

ALTER TABLE cdc_demo REPLICA IDENTITY FULL;
DELETE FROM cdc_demo WHERE id = 1;
SELECT data FROM pg_logical_slot_get_changes('demo_slot', NULL, NULL);
-- FULL：DELETE 帶完整舊列

SELECT pg_drop_replication_slot('demo_slot');
```

最後一步不要省：實驗用的 slot 不 drop，就是下一篇 Replication Slot 事故的開頭。

## 七、實務檢查清單

- [ ] 開 CDC 前先確認 `wal_level = logical` 已規劃進重啟窗口；它不是線上開關。
- [ ] CDC 目標表逐表檢查 primary key 與 replica identity：無 PK 用預設會套用不了，全表 `FULL` 會讓 WAL 與解碼成本一起漲。
- [ ] 監控 `pg_stat_replication_slots` 的 spill 增量與 slot 的 `catalog_xmin` 年齡；前者看解碼成本，後者看 catalog 清理被釘多久。
- [ ] 大批次工作拆小交易；拆不了再評估調高 `logical_decoding_work_mem` 或啟用 streaming，並確認 consumer 能處理 stream abort。
- [ ] CDC lag 排查先分清三段：publisher 解碼（walsender CPU、spill）、傳輸、consumer 套用。Publication 過濾在解碼之後，發佈的表少不代表解碼便宜。
- [ ] Consumer 必須處理 schema 演進（relation 訊息重送、欄位增減）與重送（at-least-once）：以 LSN 或交易邊界做冪等，不要假設 exactly-once。
- [ ] 自寫 consumer 不要解析 `test_decoding` 文字格式；用 `pgoutput` protocol 或成熟函式庫（見 [pg-walstream](/pg-walstream-rust-postgresql-wal-streaming/)）。
- [ ] Slot 的建立、初始 snapshot、consumer 上線要當成一個流程演練；下線時 drop slot 寫進流程，不要靠人記得（見 [Replication Slot 深度解析](/postgresql-replication-slot-wal-retention-deep-dive/)）。

Logical decoding 的本質，是用 publisher 上的 CPU 與記憶體，把物理 WAL 的三個落差（交錯、物理映像、schema 漂移）逐一補回去，換取 consumer 端乾淨的交易事件流。理解 ReorderBuffer 扣住什麼、SnapBuild 釘住什麼、spill 與 streaming 各把成本推給誰，CDC 的延遲與成本就不再是黑箱。更多同主題文章在 [PostgreSQL WAL, Logical Replication and CDC](/topics/postgresql-wal-replication-cdc/)。

## 參考資料

- [PostgreSQL 18 Documentation — Logical Decoding](https://www.postgresql.org/docs/18/logicaldecoding.html)
- [PostgreSQL 18 Documentation — Logical Replication（replica identity / streaming）](https://www.postgresql.org/docs/18/logical-replication.html)
- [PostgreSQL 18 Documentation — pg_stat_replication_slots](https://www.postgresql.org/docs/18/monitoring-stats.html)
- 原始碼：`src/backend/replication/logical/decode.c`（WAL record 分派）、`src/backend/replication/logical/reorderbuffer.c`（交易重組、spill/streaming）、`src/backend/replication/logical/snapbuild.c`（歷史 catalog snapshot）
