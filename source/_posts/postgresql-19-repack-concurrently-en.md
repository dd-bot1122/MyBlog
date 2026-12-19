---
photos:
    - "/images/og/postgresql-19-repack-concurrently.png"
title: "PostgreSQL 19 REPACK: VACUUM FULL Without the Downtime — and What It Costs"
date: 2026-12-19 15:00:00
updated: 2026-12-19 21:00:00
tags: [PostgreSQL, REPACK, Vacuum, PostgreSQL-19]
categories: [PostgreSQL, Vacuum]
keywords: PostgreSQL 19,REPACK,REPACK CONCURRENTLY,VACUUM FULL,table bloat,pg_repack,online table rewrite
description: "PostgreSQL 19 adds REPACK. REPACK (CONCURRENTLY) rewrites a bloated table and returns space to the OS while reads and writes continue, taking only a brief ACCESS EXCLUSIVE lock at the final swap. Here is how it compares to VACUUM FULL, CLUSTER, and pg_repack, plus its limits and an upgrade checklist."
lang: en
hreflang:
    zh-TW: /postgresql-19-repack-concurrently/
    en: /postgresql-19-repack-concurrently-en/
---

Every long-lived PostgreSQL table eventually bloats: rows are updated and deleted, but the table file never shrinks. Until now, returning that space to the operating system meant `VACUUM FULL` or `CLUSTER` — both take an `ACCESS EXCLUSIVE` lock, i.e. downtime — or the external `pg_repack` extension, which works well but needs separate installation and triggers.

PostgreSQL 19 moves this into core with the new `REPACK` command. `REPACK (CONCURRENTLY)` rewrites the table while reads and writes continue, taking only a brief `ACCESS EXCLUSIVE` lock for the final file swap.

This post covers where bloat comes from, how REPACK compares to the older tools, its syntax and limits, and a runnable script to create bloat and reclaim it. Measured numbers are left blank until I run it on a local PG19 instance — the method and how to read the results come first.

## Where bloat comes from

MVCC means `UPDATE` and `DELETE` leave dead tuples behind for vacuum to reclaim (I covered the details in my [autovacuum](/postgresql-autovacuum/) and [HOT update](/postgresql-hotupdate-vacuum/) notes). The short version:

- Plain `VACUUM` marks dead-tuple space as reusable but **does not return it to the OS**; the file size stays.
- After a mass delete or update, half the file can be holes — and sequential scans, backups, and cache efficiency all pay for it.
- Reclaiming that space requires rewriting the whole table. That is what REPACK does.

## The older tools, compared

| Tool | Returns space to OS | Locking | Notes |
|---|---|---|---|
| `VACUUM` | No | Does not block reads/writes | Daily maintenance, autovacuum runs it |
| `VACUUM FULL` | Yes | `ACCESS EXCLUSIVE` throughout | Full rewrite, downtime |
| `CLUSTER` | Yes | `ACCESS EXCLUSIVE` throughout | Rewrite + reorder by index |
| `pg_repack` (extension) | Yes | Brief locks | Shadow table + triggers, separate install |
| `REPACK` (PG19) | Yes | Depends on mode | Built into core |
| `REPACK (CONCURRENTLY)` (PG19) | Yes | Reads/writes continue; brief exclusive lock at swap | Concurrent mode, limits below |

## How CONCURRENTLY tracks changes: logical decoding, not triggers

The interesting part of `REPACK (CONCURRENTLY)` is how it keeps the new file in sync while the old table is still being written. `pg_repack` does this with triggers that record changes into a log table. Core REPACK instead reuses logical decoding — the same machinery behind logical replication and CDC:

1. Take a snapshot and copy the live tuples into a new table file, building new index files alongside. The main phase holds only `SHARE UPDATE EXCLUSIVE`, so reads and writes continue against the old files.
2. A temporary logical replication slot captures every change made to the old table during the copy. Those changes cannot be applied until the copy finishes, so they accumulate as a backlog (in temporary files if it grows).
3. Apply the captured changes to the new files, then take a brief `ACCESS EXCLUSIVE` lock, apply whatever arrived in the meantime, swap the files, and drop the old ones.

Three consequences follow from that design:

- **Replica identity is not optional.** Logical decoding has to identify which row each captured `UPDATE`/`DELETE` refers to, which is why `CONCURRENTLY` requires a primary key or an index-based replica identity (details in the limits below).
- **You no longer need `wal_level = logical` up front.** Before PG19, anything using logical decoding needed that setting plus a restart. PG19 raises the *effective* WAL level to `logical` automatically when the first logical slot is created (watch it via the new `effective_wal_level` setting), so the default `wal_level = replica` is enough; only `minimal` still rules `CONCURRENTLY` out. REPACK also gets its own slot pool, `max_repack_replication_slots` (default 5), so concurrent repacks do not compete with your replication slots.
- **The backlog is the cost center.** A hot table keeps generating changes that must be decoded and replayed, and the slot holds back WAL recycling while it exists. That is the trade for dropping triggers: no trigger overhead or log table on the source, but WAL retention and decode/replay work proportional to write rate during the rewrite.

This is the same logical-decoding stream I build on in [pg-walstream](/pg-walstream-rust-postgresql-wal-streaming/) and [pg2any](/pg2any-rust-introduce/) — REPACK is effectively PostgreSQL consuming its own CDC feed to keep a rewritten table current.

## Syntax and limits

```sql
-- Plain mode (locks the table, similar to VACUUM FULL)
REPACK repack_demo;

-- Concurrent mode (reads and writes continue)
REPACK (CONCURRENTLY) repack_demo;

-- Reorder by index (the CLUSTER use case)
REPACK repack_demo USING INDEX repack_demo_pkey;
```

Limits to know before running it (per the official `sql-repack` documentation):

- **A primary key or index-based replica identity is required** for `CONCURRENTLY`; it tracks concurrent changes via logical decoding and must be able to identify each row. Deferrable primary keys and `REPLICA IDENTITY NOTHING` do not work. A table built with `CREATE TABLE AS` (no primary key) will fail — the script below avoids that trap.
- Partitioned, `UNLOGGED`, temporary, system catalog, and TOAST tables cannot use `CONCURRENTLY`, and it cannot run inside a transaction block.
- It is not lock-free: the main phase holds `SHARE UPDATE EXCLUSIVE` (does not block reads/writes), but the final swap still needs a brief `ACCESS EXCLUSIVE` lock, and that window grows with the backlog of concurrent changes.
- **It is not MVCC-safe**: a long-running transaction that took its snapshot before REPACK started may see the table as empty afterwards. Check for long transactions first.
- It needs a replication slot (`max_repack_replication_slots`, default 5, settable only at server start) and `wal_level` cannot be `minimal`.
- If more than roughly 104 million rows are concurrently updated or deleted during the rewrite, the command fails; hotter write workloads pay more to track and apply changes.
- You need spare disk for the new table and indexes (roughly the live data plus index size), and it generates substantial WAL — check replica catch-up capacity in replicated setups.
- The executor needs `MAINTAIN` privilege on the table. Progress is visible in the new `pg_stat_progress_repack` view (which also covers `CLUSTER` and `VACUUM FULL`).
- REPACK is not a transaction-ID-wraparound tool; that remains plain `VACUUM`'s job.

## Try it: create bloat, then reclaim it

Runnable on PG19 (Docker `postgres:19` is enough). Numbers to be filled in after a local run.

```sql
SELECT version();

-- 1M rows. A primary key is required: REPACK (CONCURRENTLY)
-- fails without a primary key or replica identity index,
-- so do not build this table with CREATE TABLE AS.
CREATE TABLE repack_demo (
    id integer PRIMARY KEY,
    payload text NOT NULL
);
INSERT INTO repack_demo
SELECT g, repeat('x', 200) FROM generate_series(1, 1000000) g;

-- Update half the rows to create dead tuples and bloat
UPDATE repack_demo SET payload = repeat('y', 200) WHERE id % 2 = 0;

-- Table size after bloating
SELECT pg_size_pretty(pg_total_relation_size('repack_demo'));

-- Record the WAL starting point (psql variable, diffed below)
SELECT pg_current_wal_lsn() AS lsn_before \gset

\timing on
REPACK (CONCURRENTLY, ANALYZE) repack_demo;
\timing off

-- Size after reclaiming, and WAL generated along the way
SELECT pg_size_pretty(pg_total_relation_size('repack_demo')) AS size_after,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), :'lsn_before')) AS wal_generated;
```

For the dead-tuple ratio, add the extension and query it before the repack:

```sql
CREATE EXTENSION IF NOT EXISTS pgstattuple;
SELECT * FROM pgstattuple('repack_demo');
```

The four numbers worth recording:

| Metric | Before REPACK | After REPACK |
|---|---|---|
| Table size (`pg_total_relation_size`) | TBD | TBD |
| Elapsed time | — | TBD |
| WAL generated (LSN diff) | — | TBD |
| Concurrent writes blocked? | — | TBD |

To verify concurrency, keep a second session `UPDATE`-ing the same table while `REPACK (CONCURRENTLY)` runs: writes should not block, the data should be consistent afterwards, and `pg_locks` sampling shows how the locks change; watch progress in `pg_stat_progress_repack`. One documented trap is also worth testing directly: open a transaction, take a snapshot, leave it uncommitted, run the repack, then `SELECT` in that transaction and check whether it really sees an empty table.

## Upgrade checklist

- [ ] Confirm every candidate table has a primary key or replica identity index
- [ ] Check `wal_level` and `max_repack_replication_slots` before the window
- [ ] No long-running transactions holding old snapshots
- [ ] Free disk >= live table + indexes; replica WAL catch-up headroom
- [ ] Watch `pg_stat_progress_repack` during the run

Chinese version: [PostgreSQL 19 REPACK](/postgresql-19-repack-concurrently/)
