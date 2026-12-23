---
photos:
    - "/images/og/postgresql-replication-slot-wal-retention-deep-dive.png"
title: "PostgreSQL Replication Slots Deep Dive: Why pg_wal Fills the Disk and VACUUM Stalls With It"
date: 2026-12-23 14:00:00
tags: [PostgreSQL, WAL, Replication, CDC, Vacuum]
categories: [PostgreSQL, WAL]
keywords: PostgreSQL,replication slot,pg_replication_slots,restart_lsn,confirmed_flush_lsn,max_slot_wal_keep_size,idle_replication_slot_timeout,wal_status,catalog_xmin,WAL retention,logical decoding,CDC
description: "pg_wal keeps growing and max_wal_size seems ignored? An unconsumed replication slot is pinning restart_lsn. Three retention mechanisms, wal_status, and both safety valves."
lang: en
hreflang:
    zh-TW: /postgresql-replication-slot-wal-retention-deep-dive/
    en: /postgresql-replication-slot-wal-retention-deep-dive-en/
---

## Introduction: when the disk alert fires, the culprit is usually not in your tables

You get paged at 3 a.m. for disk usage, log in, and find `pg_wal` taking up hundreds of gigabytes. `max_wal_size` is set to 1GB, checkpoints are running normally, so why do WAL segments only ever accumulate? A manual `CHECKPOINT` doesn't reclaim them either. This is one of the classic PostgreSQL operations incidents, and the answer is almost always the same: **a replication slot has no consumer, its `restart_lsn` is pinned in the past, and checkpoint dares not recycle any WAL after it.**

The nastier part: a slot pins more than WAL files. A logical slot also pins `catalog_xmin`; a physical slot pins `xmin` through hot standby feedback. One forgotten CDC slot can simultaneously fill the disk, stop VACUUM from removing dead tuples, and bloat your tables — and you spend hours tuning autovacuum parameters, because autovacuum was never the problem.

For WAL write and recovery mechanics see [PostgreSQL WAL (Write-Ahead Logging)](/postgresql-wal-introduce/) (Chinese), dead tuple reclamation in [PostgreSQL AutoVacuum](/postgresql-autovacuum/) (Chinese), a Rust implementation consuming logical replication in [pg-walstream: High-Performance PostgreSQL WAL Streaming in Rust](/pg-walstream-rust-postgresql-wal-streaming/), and the broader troubleshooting workflow in my [PostgreSQL performance troubleshooting playbook](/postgresql-performance-troubleshooting-playbook/) (Chinese); more on this theme in [PostgreSQL WAL, Logical Replication and CDC](/topics/postgresql-wal-replication-cdc/).

Conclusions first, proof after:

- A replication slot is a "no data loss" promise whose price is **unbounded retention by default**: `max_slot_wal_keep_size` defaults to `-1` (unlimited) and `idle_replication_slot_timeout` (new in PostgreSQL 18) defaults to `0` (disabled). Both safety valves ship turned off.
- To judge whether a slot is dangerous, don't just look at `active`. Look at three numbers: how far `restart_lsn` lags behind, what `wal_status` says, and how long `inactive_since` has been.
- A cap is not free: when `max_slot_wal_keep_size` trips, the slot is invalidated (`wal_status = 'lost'`), the consumer cannot resume, and you must rebuild the slot and resync. You are choosing between "the primary's disk fills up" and "the consumer needs a resync" — decide in advance, and alert on both sides.

## 1. What a slot actually retains: three horizons

A slot is a cluster-level, crash-safe persistent object (its state lives under `pg_replslot/` and survives restarts). It imposes three kinds of retention on the primary, all visible in `pg_replication_slots`:

| Column | What it retains | Consequence of being pinned |
|---|---|---|
| `restart_lsn` | The oldest WAL the consumer may still need | Checkpoint cannot recycle WAL segments after this LSN; `pg_wal` grows monotonically |
| `xmin` | The oldest transaction the slot needs retained | VACUUM cannot remove tuples deleted after this transaction (for physical slots this mainly comes from standby hot standby feedback) |
| `catalog_xmin` | The oldest transaction whose system catalog state logical decoding needs | VACUUM cannot remove catalog tuples deleted after this transaction; frequent DDL bloats the catalog |

Why does a logical slot need `catalog_xmin`? Logical decoding translates heap changes in WAL back into "which table, which column, what type" after the fact, and that translation needs the catalog as it was at the time. If the old catalog versions get vacuumed away, decoding errors out or fails outright. So a logical slot pins the catalog horizon from the moment it is created, until the consumer keeps confirming progress.

This explains a common misdiagnosis: tables bloat, autovacuum runs constantly but `n_dead_tup` won't drop, and the log shows very few `removing dead row versions`. Before tuning `autovacuum_vacuum_scale_factor`, check whether some slot's `xmin` / `catalog_xmin` is stuck far in the past (query in section 6).

## 2. restart_lsn vs confirmed_flush_lsn: don't confuse the two LSNs

A logical slot has two easily confused LSNs:

- **`confirmed_flush_lsn`**: the position the consumer has confirmed receiving. Transactions committed before this LSN have been sent out and cannot be taken back. It represents *progress*.
- **`restart_lsn`**: the oldest WAL the primary must still retain. It represents the *retention floor*, and is always less than or equal to `confirmed_flush_lsn`.

A gap between the two is normal: decoding needs to restart from a consistent point, so the primary must retain enough WAL to rebuild a snapshot. But a gap that **keeps widening** is a warning sign, with two common causes:

1. **The consumer stopped or is slow**: `confirmed_flush_lsn` doesn't move, so neither does `restart_lsn`, and WAL piles up. This is the most common incident.
2. **A long-running transaction hasn't ended**: even with the consumer acking normally, a transaction that stays uncommitted for a long time prevents decoding's candidate xmin from advancing, pinning `restart_lsn` near where that transaction started. The symptom is `confirmed_flush_lsn` advancing while `restart_lsn` stands still — restarting the consumer won't help; find the long transaction (a session in `pg_stat_activity` with an old `xact_start`, or a prepared transaction).

Physical slots have no `confirmed_flush_lsn` (it is NULL), only `restart_lsn`, and the logic is the same: the longer a standby is disconnected, the more the primary retains.

## 3. The four wal_status states: the slot's health light

`pg_replication_slots.wal_status` is the officially defined four-state signal; monitoring should key off it directly instead of guessing:

| `wal_status` | Meaning | What to do |
|---|---|---|
| `reserved` | The required WAL is within `max_wal_size`; checkpoint would retain it anyway | Normal |
| `extended` | Beyond `max_wal_size`, retained extra because of the slot (or `wal_keep_size`) | Consumer is lagging; watch the trend |
| `unreserved` | Beyond the `max_slot_wal_keep_size` cap; required WAL will be removed at the next checkpoint. If the consumer catches up in time it can return to `reserved`/`extended` | Act now: rescue the consumer or accept slot loss |
| `lost` | The slot is invalidated and unusable | Drop and rebuild; consumer resyncs |

The companion column `safe_wal_size` tells you how much more WAL can be written before the slot goes `lost`. When `max_slot_wal_keep_size = -1` (the default) or the slot is already `lost`, it is NULL — in other words, under the default configuration you don't even get a number for "how much headroom is left", which is itself a reason to change the default.

Since PostgreSQL 17 there is also `invalidation_reason`: `wal_removed` (WAL was removed), `rows_removed` (catalog rows a logical slot needed were removed), `wal_level_insufficient` (`wal_level` was lowered below what decoding needs), and `idle_timeout` (next section). In a post-incident review, read this column first instead of guessing.

## 4. The two safety valves: max_slot_wal_keep_size and idle_replication_slot_timeout

### max_slot_wal_keep_size (PostgreSQL 13+, a limit on volume)

```ini
# postgresql.conf, reloadable (sighup context)
max_slot_wal_keep_size = 50GB
```

The semantics are a distance cap: at checkpoint time, if a slot's `restart_lsn` lags the current WAL write position by more than this value, the retention floor is pulled forward and the lagging slot is invalidated, leaving `invalidating obsolete replication slot` in the log. Note its relationship with `wal_keep_size`: `wal_keep_size` is an unconditional retention *floor* (for standbys not using slots, default 0); a slot is only invalidated if it lags beyond that floor. They are not competitors — one is the floor, the other the ceiling.

How to pick a value? Use a formula, not a feeling:

```
max_slot_wal_keep_size ≈ peak WAL generation rate × consumer outage you are willing to tolerate
                         and must be < free disk − max_wal_size − safety margin
```

Estimate the WAL rate by sampling `wal_bytes` from `pg_stat_wal` during peak hours (measured numbers depend on your environment; this post does not invent benchmarks). And remember: **when the cap trips, the consumer needs a resync**, so `wal_status = 'lost'` must be an alerting event, not "the system handled it automatically, all good".

### idle_replication_slot_timeout (PostgreSQL 18+, a limit on time)

```ini
# postgresql.conf, reloadable; 0 = disabled (the default)
idle_replication_slot_timeout = 3d
```

This invalidates slots idle longer than the specified time, counted from `inactive_since` (when the slot was released). The check happens at checkpoint, so actual invalidation can lag the deadline by up to one `checkpoint_timeout` (default 5 minutes); a manual `CHECKPOINT` triggers the check immediately. Two exemptions: slots that retain no WAL, and synced slots on a standby (`synced = true`, which are designed to sit idle).

The two valves guard against different incident shapes: `max_slot_wal_keep_size` defends against "the consumer is connected but can't keep up while WAL generation is fast"; `idle_replication_slot_timeout` defends against "the consumer was decommissioned long ago and the slot was forgotten, slowly eating disk". The latter is especially insidious on low-WAL-rate systems — the volume cap may not trip for months, but the slot's `catalog_xmin` stays pinned the whole time. In practice, set both: the volume cap guards the disk, the time cap guards against forgetting, and the time cap must be longer than your longest planned maintenance window (a long weekend shutdown, say), or you'll come back from maintenance to find your own safety valve shot the slot.

Version note: `idle_replication_slot_timeout` doesn't exist before 17. If your config template is shared across versions, gate it by version, or older servers will refuse to start (unrecognized configuration parameter).

## 5. Slot vs wal_keep_size vs WAL archive: choosing a retention strategy

| Strategy | Guarantee | Failure mode | Good for |
|---|---|---|---|
| Replication slot | Nothing is lost no matter how far the consumer lags (until a safety valve trips) | Retained WAL fills the disk | CDC, logical replication, important standbys |
| `wal_keep_size` | Fixed retention; predictable disk usage | A standby lagging beyond the retention must be rebuilt (reclone) | Standbys with an archive fallback |
| WAL archive (PITR) | WAL moves off the primary's disk; retention governed by archive policy | Archive failure accumulates WAL on the primary; restore needs base backup + replay | Backups, long retention, standby catch-up fallback |

The common mature combination is slot + volume cap + archive: the slot guarantees timeliness, the cap protects the primary, and the archive lets an invalidated standby catch up instead of recloning. A slot with no cap means betting the primary's availability on every consumer never failing.

One more recent change: since PostgreSQL 17, a logical slot can be marked as a failover slot (`failover = true`) and synced to a standby, so logical replication can resume from the new primary after failover. A synced slot on the standby has `synced = true` and cannot be used for decoding or dropped manually there. When designing HA, include "does the slot survive failover" in your drills, rather than discovering on failover day that CDC is broken.

## 6. Reproducible verification: watch a slot pin WAL yourself

Run this in a test environment (creating a logical slot requires `wal_level = logical`; physical slots don't). Numbers vary by environment — the point is observing the state changes:

```sql
-- 1. Create a logical slot nobody consumes (test_decoding needs a separate
--    install; pgoutput works the same for this demo)
SELECT pg_create_logical_replication_slot('demo_slot', 'pgoutput');

-- 2. Generate some WAL
CREATE TABLE demo AS SELECT generate_series(1, 100000) AS id;
CHECKPOINT;

-- 3. See how much the slot is pinning
SELECT slot_name, slot_type, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal,
       pg_size_pretty(safe_wal_size) AS headroom,
       xmin, catalog_xmin, inactive_since
FROM pg_replication_slots;

-- 4. Set a volume cap and checkpoint; watch wal_status change
--    (first set max_slot_wal_keep_size to a small value in
--     postgresql.conf or via ALTER SYSTEM, then reload)
CHECKPOINT;
SELECT slot_name, wal_status, invalidation_reason FROM pg_replication_slots;

-- 5. Clean up: a slot must be inactive before it can be dropped
SELECT pg_drop_replication_slot('demo_slot');
```

Day-to-day monitoring query (run on the primary; wire it into scheduled alerting):

```sql
SELECT slot_name, slot_type, active, wal_status, invalidation_reason,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal,
       pg_size_pretty(safe_wal_size) AS headroom,
       clock_timestamp() - inactive_since AS inactive_for,
       xmin, catalog_xmin
FROM pg_replication_slots
ORDER BY pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) DESC NULLS LAST;
```

Alerting suggestions (tune thresholds to your environment): alert immediately on `wal_status IN ('unreserved','lost')`; alert when `active = false` and `inactive_for` exceeds your defined maintenance window; alert when `retained_wal` as a share of free disk keeps climbing. Monitoring disk usage is the last line of defense; monitoring slots is the first.

Incident response order: first identify the slot's owner (who created it, who the consumer is, whether it's still needed), then decide whether to rescue the consumer, advance the slot, or drop it. If you urgently need to release WAL, `pg_replication_slot_advance('slot_name', pg_current_wal_lsn())` pushes a logical slot forward — but that **discards the changes in between**, so the consumer must afterwards tolerate a data gap or resync; stop the consumer first to avoid races. Dropping an active slot requires `pg_terminate_backend(active_pid)` first or the drop fails — which is also a reminder: behind an active slot there is a live consumer, and dropping it is a business decision, not housekeeping.

## 7. Practical checklist

- [ ] Inventory every slot: name, type, owner, consumer, tolerated outage. A slot with no owner is the next incident.
- [ ] Set `max_slot_wal_keep_size` to a finite value (WAL rate × tolerated outage, below your disk margin); don't leave the `-1` default.
- [ ] On PostgreSQL 18+, also set `idle_replication_slot_timeout`, longer than your longest planned maintenance window; on 17 and below, cover the gap with monitoring alerts.
- [ ] Monitor `pg_replication_slots`: `wal_status`, `retained_wal`, `inactive_for`, `safe_wal_size`; alert on both `lost` and `unreserved`.
- [ ] When tables bloat or vacuum seems ineffective, check slot `xmin` / `catalog_xmin` before autovacuum parameters.
- [ ] When `confirmed_flush_lsn` advances but `restart_lsn` doesn't, hunt long transactions and prepared transactions; don't restart the consumer.
- [ ] Drill the resync flow after slot invalidation (rebuild slot, fresh snapshot / reclone), and confirm the archive can cover standby catch-up.
- [ ] In HA setups, verify failover slot (17+) and synced slot behavior; include CDC resume in failover drills.
- [ ] When decommissioning any CDC / replication consumer, put "drop the slot" in the decommissioning procedure instead of relying on memory.

Related reading: [PostgreSQL 19 REPACK (CONCURRENTLY): reclaiming table bloat without downtime, and what it costs](/postgresql-19-repack-concurrently-en/), [PostgreSQL 18 Deep Dive: Asynchronous I/O (AIO) and B-tree Skip Scan](/postgresql-18-async-io-skip-scan-deep-dive-en/), and the Chinese original of this post, [PostgreSQL Replication Slot 深度解析](/postgresql-replication-slot-wal-retention-deep-dive/).

## References

- [PostgreSQL documentation: pg_replication_slots](https://www.postgresql.org/docs/18/view-pg-replication-slots.html)
- [PostgreSQL documentation: Replication settings (max_slot_wal_keep_size / idle_replication_slot_timeout)](https://www.postgresql.org/docs/18/runtime-config-replication.html)
- [PostgreSQL documentation: Logical Decoding](https://www.postgresql.org/docs/18/logicaldecoding.html)
