---
photos:
    - "/images/og/postgresql-19-repack-concurrently.png"
title: "PostgreSQL 19 REPACK: VACUUM FULL Without the Downtime — and What It Costs"
date: 2026-12-19 15:00:00
tags: [PostgreSQL, REPACK, Vacuum, PostgreSQL-19]
categories: [PostgreSQL, Vacuum]
keywords: PostgreSQL 19,REPACK,REPACK CONCURRENTLY,VACUUM FULL,table bloat,pg_repack,online table rewrite
description: "PostgreSQL 19 adds REPACK. REPACK (CONCURRENTLY) rewrites a bloated table and returns space to the OS while reads and writes continue, taking only a brief ACCESS EXCLUSIVE lock at the final swap. Here is how it compares to VACUUM FULL, CLUSTER, and pg_repack, plus its limits and an upgrade checklist."
lang: en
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

-- Primary key required: REPACK (CONCURRENTLY) fails without one,
-- so do not build this with CREATE TABLE AS.
CREATE TABLE repack_demo (
    id integer PRIMARY KEY,
    payload text NOT NULL
);
-- ... insert 1M rows, delete/update most of them, VACUUM,
-- then compare pg_total_relation_size before/after
-- REPACK (CONCURRENTLY) repack_demo;
```

## Upgrade checklist

- [ ] Confirm every candidate table has a primary key or replica identity index
- [ ] Check `wal_level` and `max_repack_replication_slots` before the window
- [ ] No long-running transactions holding old snapshots
- [ ] Free disk >= live table + indexes; replica WAL catch-up headroom
- [ ] Watch `pg_stat_progress_repack` during the run

Chinese version: [PostgreSQL 19 REPACK](/postgresql-19-repack-concurrently/)
