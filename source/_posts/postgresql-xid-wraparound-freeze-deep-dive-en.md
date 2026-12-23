---
photos:
    - "/images/og/postgresql-xid-wraparound-freeze-deep-dive.png"
title: "PostgreSQL XID Wraparound Deep Dive: Why VACUUM Must Freeze, and How to Read age(datfrozenxid)"
date: 2026-12-23 14:10:00
tags: [PostgreSQL, Vacuum, MVCC, XID, Autovacuum]
categories: [PostgreSQL, Vacuum]
keywords: PostgreSQL,XID wraparound,transaction ID,freeze,relfrozenxid,datfrozenxid,autovacuum_freeze_max_age,vacuum_freeze_min_age,aggressive vacuum,anti-wraparound,multixact
description: "XIDs are 32-bit and compared circularly: without freezing, old rows 'become future' after 2 billion transactions. Freeze mechanics, the four age thresholds, and age() monitoring, with reproducible SQL."
lang: en
hreflang:
    zh-TW: /postgresql-xid-wraparound-freeze-deep-dive/
    en: /postgresql-xid-wraparound-freeze-deep-dive-en/
---

## Introduction: the data is still there, you just can't see it

PostgreSQL has a failure mode that sounds like an urban legend but is written in black and white in the official documentation: **transaction ID wraparound**. The docs call it catastrophic data loss — then add a colder sentence: the data is actually still there, you just can't get at it.

It is not a disk failure and not a bug; it is a mathematical consequence of the MVCC design. Every row version carries the ID of the transaction that inserted it, `xmin`; deciding whether a row is visible is fundamentally a comparison of `xmin` against the current transaction's XID. And XIDs are only 32 bits wide, compared with modulo-2^32 circular arithmetic. Understand that, and you understand why VACUUM has a second job it cannot slack on, besides reclaiming dead tuples: **freezing**.

For dead-tuple reclamation basics see my [autovacuum introduction](/postgresql-autovacuum/) (Chinese), for tuple version chains the [HOT update deep dive](/postgresql-hotupdate-vacuum/) (Chinese), for replication slots pinning the xmin horizon the [replication slot deep dive](/postgresql-replication-slot-wal-retention-deep-dive/) (Chinese), and for reclaiming bloat without downtime the English [PostgreSQL 19 REPACK (CONCURRENTLY) deep dive](/postgresql-19-repack-concurrently-en/); more on this theme in [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/).

Conclusions first, proof after:

- The XID space is a **ring**, not a line. For any normal XID, 2 billion XIDs count as "the past" and 2 billion as "the future". A row, once inserted, counts as past for the next 2 billion transactions; beyond that it suddenly "becomes future" and invisible. So every table in every database **must be vacuumed at least once every 2 billion transactions** — that is an official requirement, not a suggestion.
- Freezing is the fix: VACUUM marks sufficiently old row versions as frozen, as if inserted by the special XID `FrozenTransactionId` (value 2), which is older than every normal XID forever, bypassing the circular comparison. Since PostgreSQL 9.4, freezing only sets a flag bit in the tuple header (`HEAP_XMIN_FROZEN`) and preserves the original `xmin` for forensics; it does not rewrite the field.
- There is one core number to monitor: `age(datfrozenxid)`. It says how far the oldest unfrozen XID is from now. Every other threshold — 50M, 150M, 200M, 1.6B — is a staircase built around that number.

## 1. Why 32-bit XIDs are compared circularly

Get the math straight first, and none of the parameters need memorizing.

Normal XIDs start at 3 (0 = Invalid, 1 = Bootstrap, 2 = Frozen are reserved) and increment, wrapping past 2^32. The problem: after wrapping, a new transaction's XID (say 100) is numerically smaller than old data's `xmin` (say 4,000,000,000). With ordinary integer comparison, the old data would be judged "inserted in the future" and invisible — all the old data in the database would vanish at once.

PostgreSQL's answer is circular comparison: which of two XIDs is newer is decided by their distance on the ring. Relative to the current XID, up to 2 billion (2^31) behind counts as past, up to 2 billion ahead counts as future. This is exactly correct as long as "all live XIDs are squeezed onto a small arc of the ring" — and freezing's job is to guarantee that forever: move row versions that are too old out of the circular comparison's jurisdiction, so the oldest unfrozen XID never falls more than 2 billion behind the current XID.

In other words, wraparound protection is not about the counter wrapping — wrapping is normal, inevitable, and happens every 4.29 billion transactions. It protects against **an unfrozen old XID being lapped by half a ring**.

One often-missed corollary: XID consumption rate depends on transaction count, not data volume or time. A system running 5,000 short transactions per second burns 432 million XIDs a day; the 2-billion runway lasts about 4.6 days (arithmetic derivation — sample your own rate from `pg_stat_database.xact_commit + xact_rollback`; this post invents no benchmarks). Conversely, a system with only tens of thousands of transactions a day has a runway measured in years. **So monitoring must convert the rate of change of age into remaining time, not just look at the absolute age.**

## 2. What freezing actually does: relfrozenxid and datfrozenxid

When VACUUM freezes a row, it does not touch the data itself; it sets the frozen flag in the tuple header. From then on the row is visible to all current and future transactions until deleted, and no longer participates in XID comparison.

To track "how much freeze work is still owed", the system maintains two fields:

| Field | Meaning |
|---|---|
| `pg_class.relfrozenxid` | The oldest unfrozen XID in the table as of the end of the last VACUUM that successfully advanced it (usually an aggressive vacuum) |
| `pg_database.datfrozenxid` | The minimum `relfrozenxid` across all tables in that database — the database-wide unfrozen floor |

Note that `datfrozenxid` is a **lower bound**, not a real-time exact value: it is only recomputed when VACUUM updates it. `age(datfrozenxid)` reads as "at least this old"; the true oldest unfrozen XID is newer or equal. That is also why monitoring age conservatively is correct — it is a conservative estimate by design.

Another practical point: **only VACUUM can freeze**. CHECKPOINT cannot, REINDEX cannot, restarting cannot, and `VACUUM FULL`, while it rewrites the table, is unusable in a wraparound emergency (it needs to allocate an XID; see section 5). And to advance `datfrozenxid`, the system catalogs must be vacuumed too, which is why the official emergency procedure is a database-wide VACUUM as superuser — otherwise the catalogs pin the floor.

## 3. The four age thresholds: one staircase, don't conflate them

Four similarly named parameters, each watching a different moment. Defaults (PostgreSQL 18 documentation):

| Parameter | Default | Watches | Triggers |
|---|---|---|---|
| `vacuum_freeze_min_age` | 50,000,000 | A single row version's XID age | When VACUUM scans it, only rows old enough get frozen; younger rows are left alone to avoid wasting work freezing rows that are about to be updated |
| `vacuum_freeze_table_age` | 150,000,000 | The table's `relfrozenxid` age | The next VACUUM is upgraded to an **aggressive vacuum**: it scans every page that is not all-frozen, including all-visible-but-not-all-frozen pages |
| `autovacuum_freeze_max_age` | 200,000,000 | The table's `relfrozenxid` age | **Anti-wraparound autovacuum** is forced to start — even if autovacuum is disabled, even if the table has zero dead tuples |
| `vacuum_failsafe_age` | 1,600,000,000 | The table's `relfrozenxid` age | Last resort: cost-based delay is cancelled, index vacuuming is skipped, the buffer access strategy is disabled — freeze at full speed |

Details that bite:

- **A regular VACUUM does not guarantee advancing `relfrozenxid`.** It uses the visibility map to skip pages with no dead tuples; those pages may hold very old unfrozen XIDs. Only an aggressive vacuum (scanning all non-all-frozen pages) guarantees progress. This explains the classic puzzle: "autovacuum is clearly running, why does age keep climbing?" — because it runs regular vacuums, clearing dead tuples but never scanning the pages with old XIDs.
- The effective value of `vacuum_freeze_table_age` is silently capped at `0.95 × autovacuum_freeze_max_age`, leaving room for a manual VACUUM to run before anti-wraparound kicks in. `vacuum_freeze_min_age` is effectively capped at half of `autovacuum_freeze_max_age`.
- PostgreSQL 18 added eager freezing: regular vacuum proactively scans some all-visible, not-all-frozen pages to freeze ahead of time (failure tolerance controlled by `vacuum_max_eager_freeze_failure_rate`, default 0.03), smoothing the aggressive-vacuum cost spike. Aggressive vacuum is still periodically required, just with fewer pages to scan.
- Raising `autovacuum_freeze_max_age` costs disk: `pg_xact` (commit status, 2 bits per transaction) and `pg_commit_ts` (if `track_commit_timestamp` is on) must be retained back to that horizon. The 200M default corresponds to roughly 50MB of `pg_xact` and about 2GB of `pg_commit_ts`; raising it to the 2-billion maximum means roughly 0.5GB and 20GB (official estimates). For huge static tables, raising it stretches the forced-vacuum interval — but budget those two directories first.

## 4. Who blocks freezing: three horizon pins

When anti-wraparound vacuum runs but age won't advance, the problem is usually not vacuum — someone is pinning the horizon. The documentation's emergency section lists three; check them before blaming autovacuum:

1. **Prepared transactions**: rows in `pg_prepared_xacts` with a large `age(transactionid)`. A two-phase-commit transaction holds its XID until resolved; more precisely, its pinned XID prevents `relfrozenxid` from moving past it. Remedy: commit or roll it back.
2. **Long transactions / idle in transaction**: sessions in `pg_stat_activity` with large `age(backend_xid)` or `age(backend_xmin)`. A transaction open for three days pins every table with its snapshot xmin. Remedy: end it, with `pg_terminate_backend` if necessary.
3. **Replication slots**: slots in `pg_replication_slots` with large `age(xmin)` or `age(catalog_xmin)` — the classic shape of a consumer that went offline long ago and a slot everyone forgot. This is the second injury from the [replication slot deep dive](/postgresql-replication-slot-wal-retention-deep-dive/) (Chinese): a slot pins not only WAL but also the XID horizon. Remedy: drop it after confirming the owner; if the replica is still alive, dropping may force it to be rebuilt.

The common thread: **none of these is the table's own problem, but the whole cluster pays**. The XID space is cluster-wide; if one database's `datfrozenxid` lags, writes stop for the entire cluster (the warn/stop limits are derived from the oldest `datfrozenxid` across all databases). So monitor every database, including ones nobody connects to, including easily forgotten ones like `template1`.

## 5. The end of the staircase: warnings, write stop, and the correct rescue order

If age climbs toward 2 billion, there are two hard lines (per the documentation):

- With **40 million** transactions left before the wraparound point, warnings start appearing in the log: `WARNING: database "mydb" must be vacuumed within ... transactions`.
- With **3 million** left, new XID allocation is refused: `ERROR: database is not accepting commands that assign new transaction IDs to avoid wraparound data loss`. Transactions already running can continue, but new transactions are read-only; writes and TRUNCATE fail. VACUUM itself can still run.

Rescue order (current official advice — note it differs from older docs):

1. Resolve old prepared transactions.
2. End long transactions.
3. Drop old replication slots.
4. Run VACUUM in the target database (database-wide is simplest; if time is tight, vacuum the tables with the oldest `relfrozenxid` first). **Do not use `VACUUM FULL`** — it needs an XID and will fail in this state; **do not use `VACUUM FREEZE`** — it does more work than recovery requires and slows the rescue.
5. After recovery, fix the autovacuum configuration, or you have only snoozed the alarm.

Important: **do not stop the postmaster and enter single-user mode**. Older documentation suggested this; current documentation explicitly says it is usually unnecessary and not recommended — single-user mode disables wraparound protection itself, which is more dangerous. The only exception is truncating or dropping unneeded tables before the rescue to save vacuum time; that 3-million safety margin exists for exactly that.

Multixact is a parallel system: when multiple transactions lock the same row, `xmax` holds a multixact ID — also 32-bit, also needing freezing (`vacuum_multixact_freeze_min_age` default 5,000,000, `autovacuum_multixact_freeze_max_age` default 400,000,000, `vacuum_multixact_failsafe_age` default 1.6B). Systems with heavy `SELECT ... FOR SHARE` or foreign-key checks must also monitor `mxid_age(datminmxid)`, not just the XID line.

## 6. Reproducible verification and monitoring queries

These queries run anywhere (read-only). Numbers vary by environment; the interpretation is the point:

```sql
-- 1. XID age per database (the core monitoring number)
SELECT datname,
       age(datfrozenxid) AS xid_age,
       mxid_age(datminmxid) AS mxid_age,
       datallowconn
FROM pg_database
ORDER BY age(datfrozenxid) DESC;

-- 2. Oldest tables (including TOAST; from the official docs)
SELECT c.oid::regclass AS table_name,
       greatest(age(c.relfrozenxid), age(t.relfrozenxid)) AS age
FROM pg_class c
LEFT JOIN pg_class t ON c.reltoastrelid = t.oid
WHERE c.relkind IN ('r', 'm')
ORDER BY age DESC
LIMIT 20;

-- 3. The three horizon pins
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

-- 4. Current threshold settings
SHOW vacuum_freeze_min_age;
SHOW vacuum_freeze_table_age;
SHOW autovacuum_freeze_max_age;
SHOW vacuum_failsafe_age;
```

How to read them:

- `xid_age` below `autovacuum_freeze_max_age` (default 200M) is the normal range; above it means anti-wraparound vacuum is already running or stuck — check the three pins in section 4 instead of waiting for it to heal itself.
- Divide age by your XID burn rate to get "days until 2 billion". Sample the rate by taking `xact_commit + xact_rollback` from `pg_stat_database` twice and dividing the difference by the interval. Alert on remaining days (e.g. < 7 days), which tracks real risk better than absolute age.
- Verify aggressive vacuum actually advances things: `VACUUM (VERBOSE)` or the autovacuum log (`log_autovacuum_min_duration`) prints `relfrozenxid` before/after and newly frozen pages. Age rising while vacuum keeps running in the log = a pinned horizon.

To watch freezing happen hands-on (test environment): create a table, insert rows, run `VACUUM (FREEZE, VERBOSE)`, and `age(relfrozenxid)` should drop near 0; then use `pageinspect`'s `heap_page_items` to check the tuple `t_infomask` for the frozen flag. Note `VACUUM FREEZE` is only for tests and deliberate one-off situations; in production let the threshold staircase work naturally — do not schedule a blanket FREEZE of the whole database, it freezes rows that are about to change and manufactures pointless WAL and I/O.

## 7. Practical checklist

- [ ] Monitor `age(datfrozenxid)` and `mxid_age(datminmxid)` for all databases, including ones nobody connects to; alert on converted remaining days, not just absolute values.
- [ ] Confirm autovacuum is not disabled; know that anti-wraparound vacuum forces its way in even when autovacuum is off — if it triggers, you are already in debt, not being saved effort.
- [ ] When age exceeds `autovacuum_freeze_max_age` and won't drop, check prepared transactions, long transactions, and replication slots first, autovacuum parameters second.
- [ ] Before raising `autovacuum_freeze_max_age` for large static tables to stretch the forced-vacuum interval, budget the `pg_xact` / `pg_commit_ts` disk cost.
- [ ] Do not schedule whole-database `VACUUM FREEZE`; let the 50M/150M/200M staircase operate — PG18 eager freezing smooths the peaks.
- [ ] Wire log alerting to the `must be vacuumed within` warning string; seeing it means only 40 million transactions remain — that is an incident, not a reminder.
- [ ] Rehearse the rescue order: resolve prepared → end long transactions → drop slots → superuser database-wide VACUUM; no `VACUUM FULL`, no `VACUUM FREEZE`, no single-user mode.
- [ ] Make dropping the slot part of the CDC / replication consumer decommissioning process (as in the replication slot post); a forgotten slot pins both WAL and the XID horizon.
- [ ] Systems with heavy shared row locks (`FOR SHARE`, foreign keys) additionally monitor multixact age, not just XID.

## References

- [PostgreSQL documentation: Routine Vacuuming (24.1.5 Preventing Transaction ID Wraparound Failures)](https://www.postgresql.org/docs/18/routine-vacuuming.html)
- [PostgreSQL documentation: Vacuuming settings (vacuum_freeze_min_age / vacuum_failsafe_age, etc.)](https://www.postgresql.org/docs/18/runtime-config-vacuum.html)
