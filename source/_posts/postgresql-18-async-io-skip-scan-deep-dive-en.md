---
photos:
    - "/images/og/postgresql-18-async-io-skip-scan-deep-dive.png"
title: "PostgreSQL 18 Deep Dive: How Asynchronous I/O (AIO) and B-tree Skip Scan Change the Read Path"
date: 2026-12-22 17:30:00
tags: [PostgreSQL, Performance-Tuning, B-tree, EXPLAIN]
categories: [PostgreSQL, Performance-Tuning]
keywords: PostgreSQL 18,async IO,AIO,io_method,io_workers,io_uring,effective_io_concurrency,pg_aios,skip scan,B-tree,Index Searches,multicolumn index
description: "PostgreSQL 18 AIO and B-tree skip scan: io_method modes, effective_io_concurrency default 16, pg_aios, and skip scan cost without a leading column."
lang: en
hreflang:
    zh-TW: /postgresql-18-async-io-skip-scan-deep-dive/
    en: /postgresql-18-async-io-skip-scan-deep-dive-en/
---

## Introduction: you upgraded to 18, the plan didn't change, the speed did — don't credit the wrong thing

PostgreSQL 18 (released 2025-09-25) ships two mechanisms that never appear in your SQL but directly change the read path: the **asynchronous I/O subsystem (AIO)** and **B-tree skip scan**. The first changes how a backend waits for disk; the second changes whether a multicolumn index is usable when the query has no condition on the leading column. They share a trap: both are on by default (or chosen automatically by the planner), so after an upgrade a query may get faster or slower with nothing obvious in `EXPLAIN` — unless you know which line to read and which view to query.

This post takes both mechanisms down to the parameter and execution level: how the three `io_method` modes differ, what the `effective_io_concurrency` default change from 1 to 16 really means, which operations can use AIO and which cannot; what skip scan actually rewrites inside nbtree, at what cardinality the planner picks it, and how to read `Index Searches`. For the broader performance workflow see my [PostgreSQL performance troubleshooting playbook](/postgresql-performance-troubleshooting-playbook/) (Chinese), index fundamentals in [database indexes in depth](/dbindex-1/) and [joins and index improvements](/join-index-improve/), and cost-parameter background in [execution plan cost factors](/postgresql-cost-factor-tuning/); more on this theme in [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/).

Conclusions first, proof after:

- In 18, AIO accelerates only the **read** path: sequential scan, bitmap heap scan, and vacuum (including ANALYZE block sampling). Writes, checkpoints, and WAL are out of scope.
- `io_method` defaults to `worker` (3 I/O worker processes) and can only be set at server start — a reload won't change it. `io_uring` requires a build compiled with liburing; it is not just a parameter flip.
- Skip scan does not mean "the leading column no longer matters": it is effectively one index search per distinct leading-column value. Low cardinality wins big; high cardinality and the planner walks away on its own. Column-order design principles are not repealed — there is just a new buffer.

## 1. The problem AIO solves: a backend could only wait for one read at a time

Before 18, PostgreSQL's read model was essentially synchronous: a backend needs a page that is not in shared_buffers, issues a read, waits for it, processes it, then asks for the next page. `effective_io_concurrency` with `posix_fadvise` prefetching was the old mitigation — tell the OS "you'll need these soon" — but the backend itself still waited page by page, leaving the storage device's parallelism (especially NVMe queue depth) underused. The longer the scan and the more cache misses, the more directly that request-response latency became query time.

The AIO subsystem in 18 changes the model: a backend **queues** multiple read requests, keeps executing, and harvests results when the data is actually needed. The release notes position it clearly: multiple I/O requests in flight at once, benefiting paths that read many pages — sequential scan, bitmap heap scan, vacuum. That is also why point lookups (primary-key, one page at a time) barely notice it: there are no "many pages to queue".

## 2. Three io_method modes: one queue, three executors

How the queue is executed is decided by `io_method`. The three values are defined cleanly in the official docs ([Resource Consumption](https://www.postgresql.org/docs/18/runtime-config-resource.html#GUC-IO-METHOD)):

| `io_method` | How it executes | Prerequisites | Trade-off |
|---|---|---|---|
| `worker` (default) | Backend places requests in shared memory; dedicated I/O worker processes perform the reads | None special; cross-platform | One extra process hand-off; worker count (`io_workers`, default 3) is a globally shared pool |
| `io_uring` | Backend submits and harvests directly through Linux io_uring submission/completion rings | Linux, PostgreSQL built with `--with-liburing` (Meson: `-Dliburing`); kernel and container runtime must allow io_uring syscalls | One hop less, but the strictest deployment conditions; a default container seccomp profile may block it outright |
| `sync` | AIO-eligible I/O executes synchronously | None | Effectively pre-18 behavior; useful as a control group and for incident isolation, not a performance option |

Three practical traps:

1. **`io_method` can only be set at server start.** Edit `postgresql.conf` and reload, and `SHOW io_method` still shows the old value — check this first when debugging "I changed it, why didn't it take effect".
2. **`io_uring` is a compile-time option.** Check `pg_config --configure` for liburing support before talking about kernel versions. On managed services (RDS, Cloud SQL, etc.) the provider decides; you usually cannot change it.
3. **`io_workers` only matters in `worker` mode**, and it is a pool shared by the whole instance: many backends running large scans at once can queue on 3 workers. Confirm it is really the bottleneck with the observability below before raising it. Version note: from PostgreSQL 19, `io_workers` is replaced by auto-scaling `io_min_workers`/`io_max_workers` — mind this when copying config files across versions.

## 3. effective_io_concurrency default 1 → 16: the change most people actually feel

Alongside AIO, the default of `effective_io_concurrency` rose from 1 to 16 (range 1–1000; 0 disables asynchronous requests), and `maintenance_io_concurrency` likewise defaults to 16. This parameter decides how many I/Os a single session tries to keep in flight — the width of the queue.

There is an interpretation trap here: **if scans got faster after upgrading, it may just be the new default; that does not prove your storage needs 16.** Conversely, on slow or high-latency storage (network disks, busy cloud volumes), 16 concurrent reads can amplify latency into queueing. Treat it as an experimental variable: same data, same query, compare 1 / 16 / 32, measure cold and warm cache separately, and record the read counts from `EXPLAIN (ANALYZE, BUFFERS)` to confirm you read the same pages. Measured numbers are left TBD until I run them on a target environment — this post does not invent benchmarks; a runnable script is in section 6.

Another boundary: AIO handles **reads only**. Checkpoint writes, the background writer, and WAL fsync are not AIO paths. If your bottleneck is write latency or checkpoint jitter, tuning `io_method` will not save you — go back to [autovacuum](/postgresql-autovacuum/) and the checkpoint parameters.

## 4. Observability: pg_aios and pg_stat_io

18 adds the `pg_aios` view, showing asynchronous I/O handles currently in progress. Query it from another session while a scan runs and it directly answers "is AIO actually doing anything":

```sql
-- First confirm what you are running
SHOW server_version;
SHOW io_method;
SELECT name, setting, unit, context
FROM pg_settings
WHERE name IN ('io_method', 'io_workers',
               'effective_io_concurrency', 'maintenance_io_concurrency');

-- While a scan runs, watch in-flight AIO from another session
SELECT pid, io_worker_pid, operation, off, length, target
FROM pg_aios;
```

Reading it: with `io_method = worker` you should see `io_worker_pid` populated. No rows at all may mean the scan is too small (everything cached), `effective_io_concurrency = 0`, or the scan already finished by the time you looked. For long-term trends use `pg_stat_io`, split by backend type and context, so autovacuum reads are not charged to your queries.

## 5. Skip scan: rewriting "missing leading column" into a series of equality searches

You know the traditional rule by heart: with a multicolumn B-tree `(a, b)`, a query with only `WHERE b = ?` cannot use the index, because the B-tree is ordered by `a` first and `b` values are scattered across every `a` segment. The docs state it precisely: equality conditions on leading columns (plus an inequality on the first non-equality column) bound the scan range; conditions on columns to the right only filter inside the index, saving heap accesses, without guaranteeing a smaller scan range.

Skip scan in 18 does not overturn that rule; it performs a rewrite inside nbtree, expanding `WHERE b = 5` into conceptually

```sql
WHERE a = ANY (<every possible a value in the index>) AND b = 5
```

Those `a` values are not materialized into an array up front; they are generated **on demand** as the scan advances (the skip array): for each distinct `a`, descend directly to the `(a, b = 5)` position, read the matching leaf entries, then jump to the next `a`, skipping whole stretches of leaf pages in between. So the cost model is blunt: **roughly one index search per distinct leading value**. When `a` is a status column with single-digit cardinality, a handful of searches replaces a full table scan. When `a` is a tenant_id with tens of thousands of distinct values, that is tens of thousands of searches, and the planner's costing picks a sequential scan by itself — the docs say as much: skip scan is chosen only when the leading column has few enough distinct values that most of the index is expected to be skipped.

Verification uses the new `Index Searches` counter in 18 (`EXPLAIN ANALYZE` reports the number of searches under the index scan node):

```sql
-- Reproducible example: low-cardinality leading column
CREATE TABLE orders_demo (
    id          bigint GENERATED ALWAYS AS IDENTITY,
    status      text NOT NULL,
    customer_id bigint NOT NULL,
    payload     text
);
INSERT INTO orders_demo (status, customer_id, payload)
SELECT (ARRAY['new','paid','shipped','done','cancelled'])[1 + (g % 5)],
       (g * 7919) % 50000,
       repeat('x', 100)
FROM generate_series(1, 500000) AS g;
CREATE INDEX orders_demo_status_customer_idx
    ON orders_demo (status, customer_id);
ANALYZE orders_demo;

-- Only the second column given: on 18 expect an Index Scan with
-- Index Searches roughly equal to the distinct count of status
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, status FROM orders_demo WHERE customer_id = 4242;
```

Check three things: whether an index scan was chosen, whether `Index Searches` is close to the distinct count (extras are usually boundary searches), and how buffer reads compare with the sequential-scan plan. If the planner still picks a seq scan, check the leading column's actual cardinality (`SELECT count(DISTINCT status) FROM orders_demo;`) and whether statistics are fresh before suspecting the feature is off — skip scan has no switch; it is part of the planner's cost choice.

The trade-off, plainly: skip scan can make "a second index just for the second column" redundant when the leading column is low-cardinality, but **do not drop indexes or scramble column order because of it**. Columns for high-frequency queries still belong in front; skip scan is a buffer, not a replacement for design principles. Before dropping an index, run the verification above on real data distribution and watch `pg_stat_user_indexes` for a while.

## 6. Reproducible verification script (numbers TBD)

```sql
-- AIO comparison: the same scan at different queue widths
-- Note: io_method needs a restart; here we only tune session-level
-- effective_io_concurrency
SET effective_io_concurrency = 1;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM orders_demo WHERE payload LIKE '%x%';
SET effective_io_concurrency = 16;
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM orders_demo WHERE payload LIKE '%x%';
SET effective_io_concurrency = 0;  -- disable async requests as the control
EXPLAIN (ANALYZE, BUFFERS) SELECT count(*) FROM orders_demo WHERE payload LIKE '%x%';
```

Fix three things when measuring: data size (the table must exceed cache, or you are measuring memory), cache state (restart between groups or use different data), and concurrency (single-session and multi-session results differ; `io_workers` is a shared pool). The performance numbers in this post stay TBD until measured on a target environment; I do not cite other people's benchmarks as my own conclusions.

## 7. Practical checklist

- [ ] `SHOW io_method` to confirm the effective value; editing the config without a restart changes nothing.
- [ ] Before wanting `io_uring`, confirm liburing build support via `pg_config --configure`, then container seccomp and kernel allowances.
- [ ] After an upgrade changes scan speed, separate AIO itself from the `effective_io_concurrency` 1→16 default with 0/1/16 controls.
- [ ] If the bottleneck is writes, checkpoints, or WAL, do not tune AIO — that is not its path.
- [ ] Query `pg_aios` during large scans to confirm AIO is in flight; use `pg_stat_io` split by backend type for trends.
- [ ] For multicolumn-index queries missing the leading column, use `EXPLAIN (ANALYZE, BUFFERS)` and check whether `Index Searches` is close to the leading column's distinct count.
- [ ] Do not expect skip scan at high leading-column cardinality; high-frequency query columns still go first, and verify on real distribution before dropping a "redundant" index.
- [ ] When copying config across 18/19, note `io_workers` is replaced by `io_min_workers`/`io_max_workers` in 19.

Related reading: [PostgreSQL 19 REPACK: VACUUM FULL without the downtime — and what it costs](/postgresql-19-repack-concurrently-en/), and the Chinese original of this post, [PostgreSQL 18 深度解析：非同步 I/O（AIO）與 B-tree Skip Scan 如何改變讀取路徑](/postgresql-18-async-io-skip-scan-deep-dive/).

## References

- [PostgreSQL 18 Release Notes](https://www.postgresql.org/docs/18/release-18.html)
- [Resource Consumption (io_method / io_workers / effective_io_concurrency)](https://www.postgresql.org/docs/18/runtime-config-resource.html#GUC-IO-METHOD)
- [Multicolumn Indexes (skip scan)](https://www.postgresql.org/docs/18/indexes-multicolumn.html)
