---
photos:
    - "/images/og/postgresql-subtransaction-overflow-pg-subtrans-deep-dive.png"
title: PostgreSQL Subtransaction 深度解析：為什麼第 65 個 SAVEPOINT 讓全庫查詢一起變慢？
date: 2027-01-01 09:16:00
tags: [PostgreSQL, MVCC, Internals, Performance]
categories: [PostgreSQL, Internals]
keywords: PostgreSQL,subtransaction,savepoint,subxid overflow,pg_subtrans,SubtransSLRU,PGPROC_MAX_CACHED_SUBXIDS,PL/pgSQL EXCEPTION,pg_stat_slru,subtransaction_buffers,MVCC
description: "每個 backend 只在 shared memory 公告 64 個 subxid；超過後，其他 session 的可見性判斷被迫查 pg_subtrans SLRU。本文拆 overflow 機制、隱形 subtransaction 來源與判讀 SQL，附可重現實驗。"
lang: zh-tw
---

## 前言：慢的不是那支批次，是一起陪跑的 OLTP

有一類 PostgreSQL 事故的形狀很固定：某支夜間批次或匯入程式跑起來之後，線上 OLTP 查詢全面變慢，`pg_stat_activity` 裡一堆 session 卡在 `LWLock` 的 `SubtransSLRU` / `SubtransBuffer` 等待，但慢查詢本身的執行計畫完全正常、也沒碰到熱門列鎖。最後追到的元兇，往往是一支在單一交易裡開了成千上萬個 subtransaction 的程式——而它自己可能跑得好好的，付代價的是其他所有人。

站內的 [Snapshot 與 xmin Horizon 深度解析](/postgresql-snapshot-xmin-horizon-deep-dive/) 講了 snapshot 如何用 xmin/xmax/xip 名單判斷可見性；[XID Wraparound 深度解析](/postgresql-xid-wraparound-freeze-deep-dive/) 講 XID 的環形比較與 freeze。本文補中間缺的一塊：**subtransaction 的 XID 不在 snapshot 名單上時，可見性判斷要去哪裡查、為什麼查起來那麼貴。**

先講結論：

- **每個 backend 只在 shared memory 公告 64 個 subxid**（原始碼常數 `PGPROC_MAX_CACHED_SUBXIDS`）。這是為了讓 snapshot 掃描便宜：取 snapshot 時掃一遍 ProcArray 就能收集所有進行中的 XID。
- **第 65 個有寫入的 subtransaction 讓該 backend 進入 overflow 狀態**。之後其他 session 遇到「不在名單上的 XID」時，不能再假設它已結束，必須去查 `pg_subtrans` SLRU 找它的父交易，再判斷父交易的狀態。成本由全庫的可見性判斷共同承擔。
- **Subtransaction 多半是隱形的**：`SAVEPOINT` 之外，每個 PL/pgSQL `BEGIN ... EXCEPTION` 區塊、ORM 的 nested transaction、JDBC 的 autosave 都會開。逐列包 EXCEPTION 的匯入迴圈，是最常見的 overflow 來源。
- **PG17 的 `subtransaction_buffers` 只能緩解、不能根治**：它放大 SLRU 快取、減少 I/O，但 64 的公告上限沒有變。真正的修法是讓單一交易內的 subtransaction 數量回到 64 以下，或乾脆不要逐列開。

## 一、Subtransaction 從哪裡來：你沒寫 SAVEPOINT，不代表沒有

Subtransaction 是交易內的巢狀單位：可以單獨 commit（release）或 abort（rollback to savepoint），父交易不受影響。它的來源比想像中多：

| 來源 | 觸發方式 | 常見場景 |
|---|---|---|
| 明確的 `SAVEPOINT` | SQL 指令 | 應用層手動控制部分 rollback |
| PL/pgSQL `EXCEPTION` 區塊 | 進入帶 `EXCEPTION` 的 `BEGIN ... END` | 逐列 `INSERT` 包例外處理、跳過重複鍵 |
| ORM nested transaction | 框架在已開交易內再開交易時轉成 savepoint | Spring `Propagation.NESTED`、Django `atomic()` 巢狀區塊 |
| JDBC autosave | `autosave=always` 每句 SQL 前自動下 savepoint | 想模擬其他資料庫的 statement-level rollback |

兩個關鍵細節決定了它什麼時候開始花錢：

1. **只有寫入才分配 subxid**。唯讀的 subtransaction 不占 XID；一旦它（或它的子層）寫入資料、取得列鎖，就分配一個真實的 XID 並寫進 tuple header。換句話說，純查詢的 EXCEPTION 區塊相對便宜，逐列寫入的迴圈才是問題。
2. **Release 不等於消失**。Subtransaction commit 後，它寫入的 tuple 上留著它的 subxid，其他 session 判斷可見性時仍需要知道「這個 subxid 屬於哪個頂層交易、那個交易結束了沒」。所以計數是「這個頂層交易累積開過多少有寫入的 subtransaction」，不是「同時巢狀幾層」——迴圈裡逐列開、逐列 release，照樣在第 65 列 overflow。這是最多人誤判的一點。

## 二、64 的由來：snapshot 名單的空間預算

[Snapshot 篇](/postgresql-snapshot-xmin-horizon-deep-dive/)說過，snapshot 的 `xip` 名單來自掃描 ProcArray：每個 backend 在自己的 `PGPROC` 結構裡公告目前的頂層 XID 與 subxid 陣列。`src/include/storage/proc.h` 裡的註解把取捨寫得很白：

- 每個 backend 公告最多 `PGPROC_MAX_CACHED_SUBXIDS`（64）個未 abort 的 subxid，其他 backend 必須把這些 XID 視為進行中。
- 如果沒有任何 backend overflow，snapshot 掃描就能斷定「不在名單上的 XID 不是進行中交易」，可見性判斷到此結束。
- 一旦有人 overflow，這個斷定失效：名單外的 XID 可能是一個沒被公告的 subxid，必須另行查證。

為什麼不把 64 改大？因為這個陣列在每個 backend 的 `PGPROC` 裡、每次取 snapshot 都要掃。連線數上千時，陣列每大一格，`GetSnapshotData()` 掃描 ProcArray 的成本就線性增加，而且這是**每句查詢都要付**的成本。64 是「讓絕大多數交易裝得下、又不拖慢所有人的 snapshot」這個取捨的結果，它是編譯期常數，沒有 GUC 可以調。

## 三、Overflow 之後：pg_subtrans 與全庫買單

`pg_subtrans` 是 SLRU（Simple LRU）管理的對照表，記錄每個 subxid 的父 XID（`src/backend/access/transam/subtrans.c`）。它只需要記住「還開著的交易」的關係，交易結束後對應頁面就可以回收截斷，所以它不是 WAL 的一部分、也不需要 crash 後完整還原。

Overflow 發生後，可見性判斷的路徑變成：

1. 讀到 tuple header 的 `xmin`，發現它不在 snapshot 的 `xip` 名單、也不是已知的頂層交易。
2. 查 `pg_subtrans`，沿父鏈往上找到頂層交易（`SubTransGetTopmostTransaction()`）。
3. 用頂層交易的狀態（進行中 / 已 commit / 已 abort）決定這列可不可見。

貴的地方在第 2 步的三個放大器：

- **頻率**：這不是偶爾查一次。只要 overflow 的交易還開著、它寫過的列被其他查詢掃到，每一列都可能觸發查詢；高並發 OLTP 每秒取成千上萬次 snapshot，查證路徑被反覆走。
- **競爭**：SLRU 快取由 LWLock 保護。PG17 之前 `pg_subtrans` 是固定大小（32 個 buffer）加單一鎖，所有 backend 擠同一把鎖，等待事件就是 `SubtransSLRU`；快取沒命中要讀磁碟時則是 `SubtransBuffer`。
- **範圍**：overflow 是一個 backend 的狀態，但查證成本由其他所有 backend 承擔。批次程式自己可能毫無感覺，OLTP 卻全面排隊——這正是前言那個事故形狀的機制原因。Hot standby 上同理：primary 的 overflow 狀態會隨 running transactions 資訊傳到 standby，standby 的唯讀查詢一樣要走查證路徑。

PG17 改善了後半段：新增 `subtransaction_buffers` 參數（預設 `0` 表示自動，取 `shared_buffers / 512`、夾在 16 到 1024 個 block 之間，需重啟生效），SLRU 鎖也改成分 bank 的多把鎖。效果是快取命中率提高、鎖競爭下降；但公告上限仍是 64，overflow 的查證路徑依然存在。把它當止痛藥可以，當根治不行。

## 四、怎麼確認是它：三個觀測點

```sql
-- 1. 等待事件分佈：SubtransSLRU / SubtransBuffer 成堆就是簽名
SELECT wait_event_type, wait_event, count(*)
FROM pg_stat_activity
WHERE state = 'active'
GROUP BY 1, 2
ORDER BY count(*) DESC;

-- 2. SLRU 活動量（PG13+）：看兩次取樣的增量，blks_read 成長代表在付磁碟 I/O
SELECT name, blks_zeroed, blks_hit, blks_read, blks_written
FROM pg_stat_slru
WHERE name = 'Subtrans';

-- 3. 找嫌疑犯：overflow 需要長交易承載，通常是最老的那幾個寫入交易
SELECT pid, now() - xact_start AS xact_age, state, left(query, 80) AS query
FROM pg_stat_activity
WHERE backend_xid IS NOT NULL
ORDER BY xact_start
LIMIT 10;
```

判讀順序：先看等待事件確認是 Subtrans 家族，再看 `pg_stat_slru` 增量確認查證量，最後用最老寫入交易定位程式。注意 `pg_stat_slru` 是累計計數器，要比增量不要看絕對值；嫌疑犯的 query 文字常常只看得到外層呼叫（例如一支 `CALL import_proc()`），真正逐列開 EXCEPTION 的迴圈在函數裡面，要去讀函數定義。

## 五、可重現實驗：70 列就 overflow

以下在測試實例執行，不附實測輸出，數字以你的環境為準。重點是觀察「逐列 release 也照樣 overflow」與 SLRU 計數器變化：

```sql
CREATE TABLE subxact_demo (id int PRIMARY KEY);

-- 取樣前
SELECT blks_hit, blks_read FROM pg_stat_slru WHERE name = 'Subtrans';

-- 單一交易內逐列開 EXCEPTION 區塊（每個區塊 = 一個 subtransaction）
BEGIN;
DO $$
BEGIN
  FOR i IN 1..200 LOOP
    BEGIN
      INSERT INTO subxact_demo VALUES (i);
    EXCEPTION WHEN unique_violation THEN
      NULL;  -- 跳過重複：最常見的逐列例外處理寫法
    END;
  END LOOP;
END $$;
-- 此交易尚未 commit，已開 200 個有寫入的 subtransaction，遠超 64
```

此時在另一個 session 查詢這張表（或任何會掃到這些列的查詢），可見性判斷就要走 `pg_subtrans` 查證；回到第一個 session commit 後再取樣 `pg_stat_slru`，比較 `blks_hit` / `blks_read` 增量。對照組是把同一批資料改成 set-based 寫法，完全不開 subtransaction：

```sql
INSERT INTO subxact_demo
SELECT generate_series(1, 200)
ON CONFLICT (id) DO NOTHING;
```

同樣的「跳過重複」語意，`ON CONFLICT DO NOTHING` 不需要 subtransaction，也不需要逐列往返。這是把逐列 EXCEPTION 改掉的第一選擇；只有錯誤種類無法用 `ON CONFLICT` 表達（例如要記錄失敗原因、或錯誤來自其他約束）時，才需要保留例外處理——那時把 EXCEPTION 區塊移到批次層級（一批一個、失敗整批處理），而不是逐列一個。

## 六、修法排序：先消滅，再分批，最後調參數

1. **消滅逐列 subtransaction**：跳過重複用 `ON CONFLICT`；先驗證後寫入改成 set-based 的 `INSERT ... SELECT ... WHERE NOT EXISTS`；ORM 的 nested transaction 檢查是否真的需要部分 rollback，不需要就關掉巢狀。
2. **把長交易切小**：匯入/批次程式每 N 列 commit 一次，讓每個頂層交易的 subtransaction 累積量壓在 64 以下，也順便縮短 [xmin horizon](/postgresql-snapshot-xmin-horizon-deep-dive/) 的釘住時間。切批大小要同時考慮 subtransaction 數量，不只是列數。
3. **EXCEPTION 區塊上移**：真的需要例外處理時，一個區塊包一批，失敗時整批降級處理（例如改逐列重試那一批），正常路徑不付 subtransaction 成本。
4. **關掉 autosave 類設定**：JDBC `autosave=always` 是每句 SQL 一個 savepoint，在長交易裡等於保證 overflow；需要 statement-level rollback 的場景先評估改寫法，而不是開這個開關。
5. **最後才是參數**：PG17+ 可調高 `subtransaction_buffers`（需重啟）緩解 SLRU 壓力；PG16 以前沒有這個參數。這一步只在前四步做完仍有壓力時才考慮。

## 七、實務檢查清單

- [ ] 監控 `pg_stat_activity` 的 `SubtransSLRU` / `SubtransBuffer` 等待與 `pg_stat_slru` 中 `Subtrans` 的增量；兩者一起出現就是 overflow 事故的簽名。
- [ ] 程式碼審查時搜尋逐列 `EXCEPTION` 區塊、迴圈內的 `SAVEPOINT`、ORM nested transaction 與 JDBC autosave 設定——這四處是隱形 subtransaction 的全部主要來源。
- [ ] 記住計數方式：單一頂層交易累積的有寫入 subtransaction 超過 64 就 overflow，逐列 release 不重置計數；只有 commit 頂層交易才清零。
- [ ] 批次切分同時受列數與 subtransaction 數約束；切批後確認每批 subtransaction 量在 64 以下。
- [ ] 跳過重複優先用 `ON CONFLICT DO NOTHING`，不要用逐列例外處理模擬。
- [ ] Hot standby 查詢變慢時，把 primary 的長交易與 overflow 一併排查，不要只看 standby 本身。
- [ ] PG17+ 調 `subtransaction_buffers` 前先確認已做完消滅與分批；它緩解 SLRU，不改變 64 的公告上限。

Subtransaction 的設計本身沒有問題：它用 64 格公告陣列換取便宜的 snapshot，讓絕大多數交易完全無感。問題出在逐列例外處理這類寫法把「偶爾用一次的部分 rollback」變成「每列用一次」，越過預算後成本又由全庫分攤。理解 64 這個數字守護的是什麼，`SubtransSLRU` 就從神秘等待事件變成明確的程式碼訊號。更多同主題文章在 [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/)；整體排查順序見 [PostgreSQL 效能調校實戰](/postgresql-performance-troubleshooting-playbook/)。

## 參考資料

- [PostgreSQL 18 Documentation — Savepoints](https://www.postgresql.org/docs/18/sql-savepoint.html)
- [PostgreSQL 18 Documentation — PL/pgSQL Error Trapping](https://www.postgresql.org/docs/18/plpgsql-control-structures.html)
- [PostgreSQL 18 Documentation — pg_stat_slru](https://www.postgresql.org/docs/18/monitoring-stats.html)
- [PostgreSQL 18 Documentation — subtransaction_buffers](https://www.postgresql.org/docs/18/runtime-config-resource.html)
- 原始碼：`src/include/storage/proc.h`（`PGPROC_MAX_CACHED_SUBXIDS` 與公告陣列）、`src/backend/access/transam/subtrans.c`（`pg_subtrans` SLRU 與父鏈查詢）、`src/backend/storage/ipc/procarray.c`（snapshot 掃描與 overflow 判定）
