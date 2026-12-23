---
photos:
    - "/images/og/pgvector-toast-halfvec-hnsw.png"
title: "Why Is pgvector Slow? Beyond HNSW: TOAST, halfvec, and STORAGE PLAIN"
date: 2026-12-23 14:10:00
tags: [PostgreSQL, pgvector, TOAST, HNSW, halfvec, Performance-Tuning]
categories: [PostgreSQL, Performance-Tuning]
keywords: pgvector,PostgreSQL,TOAST,halfvec,HNSW,STORAGE PLAIN,detoast,iterative index scan,vector storage,embedding
description: "A 1536-dim vector is 6,152 bytes, far past the TOAST threshold. Storage size, detoast, planner costing, halfvec vs STORAGE PLAIN, with reproducible SQL."
lang: en
hreflang:
    zh-TW: /pgvector-toast-halfvec-hnsw/
    en: /pgvector-toast-halfvec-hnsw-en/
---

## Introduction: the index is built, and it is still slow

The usual pgvector tuning path is: build HNSW, tune `hnsw.ef_search`, then tune `m` and `ef_construction`. All of that matters, but it only governs how the graph is walked. If your embeddings are 768, 1024, or 1536 dimensions, another cost sits outside the graph — and it usually happens first: **the vector is not in the main table's page at all; it lives in the TOAST table**.

This post starts from the storage layer: first the arithmetic, then how TOAST changes both I/O and planner decisions, then the trade-offs among `vector`, `halfvec`, and `STORAGE PLAIN`. I covered the TOAST mechanism itself (varlena header, chunking, detoast flow) in [PostgreSQL varlena and TOAST deep dive](/postgresql-varlena-toast-deep-dive/) (Chinese); here I only deal with what happens when it collides with vectors. For the broader performance workflow see the [PostgreSQL performance troubleshooting playbook](/postgresql-performance-troubleshooting-playbook/) (Chinese), page layout in [PostgreSQL pages in depth](/postgresql-page-deepknow/) (Chinese), and the English [PostgreSQL 18 AIO and skip scan deep dive](/postgresql-18-async-io-skip-scan-deep-dive-en/) and [PostgreSQL 19 REPACK (CONCURRENTLY)](/postgresql-19-repack-concurrently-en/); more on this theme in [PostgreSQL Internals and Performance](/topics/postgresql-internals-performance/).

Conclusions first, proof after:

- A 1536-dim `vector` is 6,152 bytes, far beyond the roughly 2 KB TOAST threshold; with default storage it is almost certainly out-of-line.
- pgvector's official performance advice is two sentences: use `halfvec` to shrink the working set, and use `PLAIN` storage. Both are about the storage layer, not the index layer.
- `PLAIN` is not free: it stuffs the large column back into the heap page, and you pay in scans of other columns, updates, and vacuum. Whether it wins depends on your query shape.

## 1. Do the arithmetic first: a vector is a large column, not a normal one

Per the official pgvector documentation ([pgvector/pgvector](https://github.com/pgvector/pgvector)):

- `vector`: `4 * dimensions + 8` bytes (one float32 per dimension)
- `halfvec`: `2 * dimensions + 8` bytes (one float16 per dimension)

| Dimensions | `vector` | `halfvec` | Against an 8 KB page |
|---|---|---|---|
| 384 | 1,544 B | 776 B | Both can stay inline |
| 768 | 3,080 B | 1,544 B | `vector` crosses the TOAST threshold |
| 1024 | 4,104 B | 2,056 B | `halfvec` sits near the threshold |
| 1536 | 6,152 B | 3,080 B | Both cross the threshold |
| 3072 | 12,296 B | 6,152 B | `vector` exceeds one page and the 2000-dim HNSW limit |

PostgreSQL starts TOASTing when a tuple exceeds roughly 2 KB (`TOAST_TUPLE_THRESHOLD`, on the order of a quarter of a page). In other words, **a `vector` column of 768 dimensions or more will, under the default storage strategy, basically always be moved to the TOAST table**, leaving only an external pointer in the main table. That is by design, not an anomaly — but it changes three things.

## 2. The three hidden taxes TOAST levies on vector queries

### 1. Detoast: every touch of the vector reads another table

Distance computation needs the complete vector value. If the vector is in TOAST, the executor follows the pointer, fetches the chunks from the TOAST table, and reassembles them (detoast) before it can evaluate `<=>`. The HNSW index stores its own copy of the vectors, so graph traversal itself does not touch the heap; but the moment a query goes back to the heap for other columns, runs an exact search over the whole table, or re-ranks, the detoast cost appears. In `EXPLAIN (ANALYZE, BUFFERS)` it is never labelled "TOAST" — it just shows up as more buffer reads than expected, which is exactly why it gets missed.

### 2. The planner cannot see out-of-line size

pgvector's official Troubleshooting section says it plainly: planner cost estimation does not account for out-of-line storage, so a table that is actually large can "look small" to the planner, parallel table scans get under-costed and never chosen, and exact search runs as a serial scan. The two official remedies are lowering the parallel-scan thresholds, or storing vectors inline (`SET STORAGE PLAIN`). In other words, what TOAST distorts here is not I/O — it is **plan choice**.

### 3. No compression by default: TOAST holds the full size

pgvector's default storage is `EXTERNAL` (for `vector`, since 0.6), not the `EXTENDED` common for other varlena types: out-of-line is allowed, compression is not attempted. So a 1536-dim vector sits in TOAST as the full 6,152 bytes in chunks — no space saved by compression, and no CPU spent trying. Conversely, if you manually switch the column to `EXTENDED` or `MAIN`, a high-entropy array of floats mostly will not compress; you just pay for the attempt. Check what storage your column actually has instead of guessing:

```sql
SELECT attname, attstorage
FROM pg_attribute
WHERE attrelid = 'items'::regclass AND attnum > 0 AND NOT attisdropped;
-- p = PLAIN, e = EXTENDED, x = EXTERNAL, m = MAIN
```

## 3. Three storage combinations, and what each one costs

### `vector` with default storage

Main-table tuples stay small, so scans and updates of non-vector columns are cheap; the price is the three taxes above: detoast, planner underestimation, and the full uncompressed volume in TOAST. This fits workloads where vector queries are a small share and the table is mostly ordinary OLTP columns.

### `halfvec`: halve the working set first

The first step in the official Scaling advice is "use `halfvec` instead of `vector` in the table". At 1536 dimensions that is 6,152 B down to 3,080 B; heap, TOAST, and the HNSW index all shrink with it, and more vectors fit in cache. A side benefit: the HNSW/IVFFlat dimension limit is 2000 for `vector` and 4000 for `halfvec`, so a 3072-dim model cannot be indexed as `vector` but can as `halfvec`.

The cost is precision: float16 has far fewer effective bits than float32, and distance ordering gets perturbed. **This cannot be judged by feel; measure recall** (method in the next section). If recall drops too much, there is a middle path: keep `vector` in the table and build an expression index at half precision (`USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops)`); queries must then write the same cast expression for the planner to use that index.

### `STORAGE PLAIN`: stuff the vector back into the heap page

`PLAIN` forbids both compression and out-of-line storage; the vector lives directly in the main-table tuple. The docs call this the "best performance" storage, and the reasoning maps to the taxes above: no detoast, and the table size the planner sees is real.

The costs are equally real:

- One row of 1536-dim `vector` takes over 6 KB, so an 8 KB page holds basically one row. A query that only wants id and title still reads the whole page, and the buffer cache fills with vectors.
- Updating other columns writes a new version of the whole row, vector included, so WAL and vacuum costs grow with it; the space condition for HOT updates also gets harder to satisfy.
- The tuple must fit in a single page: a 3072-dim `vector` is 12,296 B and simply cannot be `PLAIN`. That path does not exist.

So the common practical combination is **`halfvec` + `STORAGE PLAIN`**: 3,080 B per row, about two rows per page, no detoast, without collapsing to one row per page. The official example is exactly `embedding halfvec(3) STORAGE PLAIN`.

| Combination | Detoast | Planner estimate | Non-vector query cost | Precision |
|---|---|---|---|---|
| `vector` default | Yes | Underestimates out-of-line | Low | Full |
| `halfvec` default | Still possible | Underestimates | Low | Reduced |
| `vector` + PLAIN | No | Correct | High (~1 row/page) | Full |
| `halfvec` + PLAIN | No | Correct | Medium (~2 rows/page) | Reduced |

## 4. How to verify: run it yourself, do not trust other people's numbers

The script below runs directly on PostgreSQL with pgvector installed (an image like `pgvector/pgvector:pg18` works; check the version first: `SELECT extversion FROM pg_extension WHERE extname = 'vector';`). It builds three tables with the same random vectors and compares their size distribution. **Timings and buffer counts are deliberately not pre-filled here** — run it and fill in your own environment's numbers; someone else's benchmark says nothing about your data distribution.

```sql
CREATE EXTENSION IF NOT EXISTS vector;

-- Generate one random 1536-dim vector (text assembly + cast, avoiding array type mismatches)
CREATE OR REPLACE FUNCTION rand_vec1536() RETURNS vector(1536) AS $$
  SELECT ('[' || string_agg(random()::text, ',') || ']')::vector(1536)
  FROM generate_series(1, 1536);
$$ LANGUAGE sql VOLATILE;

CREATE TABLE vec_default (id bigint PRIMARY KEY, embedding vector(1536));
CREATE TABLE vec_plain   (id bigint PRIMARY KEY, embedding vector(1536) STORAGE PLAIN);
CREATE TABLE half_plain  (id bigint PRIMARY KEY, embedding halfvec(1536) STORAGE PLAIN);

INSERT INTO vec_default SELECT g, rand_vec1536() FROM generate_series(1, 20000) g;
INSERT INTO vec_plain   SELECT id, embedding FROM vec_default;
INSERT INTO half_plain  SELECT id, embedding::halfvec(1536) FROM vec_default;

-- Sizes: look at heap / TOAST / total separately, not just pg_total_relation_size
SELECT relname,
       pg_size_pretty(pg_relation_size(oid))       AS heap,
       pg_size_pretty(pg_relation_size(reltoastrelid)) AS toast,
       pg_size_pretty(pg_total_relation_size(oid)) AS total
FROM pg_class
WHERE relname IN ('vec_default', 'vec_plain', 'half_plain');

SELECT pg_column_size(embedding) FROM vec_default LIMIT 1;  -- expect 6152
```

How to read it: `vec_default` should have a small heap and a large TOAST table; `vec_plain` the reverse, with heap roughly row-count times one page; `half_plain` heap on the order of half of `vec_plain`. If that is not what you see, check `attstorage` and the actual dimensions before touching index parameters.

Then measure the query side. Exact search (no index) exposes detoast and parallel-scan problems best:

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id FROM vec_default
ORDER BY embedding <=> (SELECT embedding FROM vec_default WHERE id = 1)
LIMIT 10;
-- Run once each for vec_plain / half_plain; compare buffers and whether Gather / Parallel Seq Scan appears
```

Then build HNSW and measure recall, not just speed. The official way to measure recall is to compare approximate results against exact results:

```sql
CREATE INDEX ON half_plain USING hnsw (embedding halfvec_cosine_ops);

-- Exact baseline (index scan disabled)
BEGIN;
SET LOCAL enable_indexscan = off;
SELECT id FROM half_plain
ORDER BY embedding <=> (SELECT embedding FROM half_plain WHERE id = 1)
LIMIT 10;
COMMIT;

-- Approximate: same query with the index enabled; the overlap of the two id lists
-- is an approximate observation of recall@10
-- hnsw.ef_search defaults to 40; raising it trades speed for recall
SET hnsw.ef_search = 100;
```

Numbers to record from your run (TBD):

| Metric | vec_default | vec_plain | half_plain |
|---|---|---|---|
| Heap / TOAST size | TBD | TBD | TBD |
| Exact search buffers and time | TBD | TBD | TBD |
| HNSW index size | TBD | TBD | TBD |
| recall@10 (ef_search=40 / 100) | TBD | TBD | TBD |

## 5. Filters eating your results: iterative index scan

Another common symptom beyond HNSW tuning: add `WHERE category_id = ?` and `LIMIT 10` returns only 3 rows. HNSW first picks candidates by distance, then applies the filter; filtered-out candidates are not replaced. Since pgvector 0.8 there is iterative index scan: the index keeps scanning until the limit is filled or a cap is hit.

```sql
-- Since pgvector 1.0, HNSW iterative scan is on by default;
-- older versions need it enabled manually:
SET hnsw.iterative_scan = strict_order;   -- or relaxed_order: slight disorder allowed, better recall
SET hnsw.max_scan_tuples = 20000;         -- default 20000, prevents unbounded scanning
```

Mind the version difference: 1.0 turned HNSW iterative scan on by default, and the docs warn that queries with a distance filter (`WHERE embedding <-> ? < 5 ORDER BY ... LIMIT`) can get slower because of it, recommending a materialized CTE instead — take the nearest neighbors first, filter by distance in the outer query. Inventory that query shape before upgrading. And do not forget the traditional tools for the filter column itself: a B-tree index with exact search for low selectivity, partial indexes for few distinct values, partitioning for multi-tenancy — the docs have examples for all of these, and they often beat HNSW parameter tuning.

## 6. Practical checklist

1. Do the arithmetic first: `4 * dims + 8` (or `2 * dims + 8` for halfvec). Past roughly 2 KB, assume it is in TOAST and prove it with `pg_relation_size(reltoastrelid)`; do not guess.
2. Check `attstorage` to confirm the column's actual storage strategy. The default `EXTERNAL` (x) does not compress; manually switching to `EXTENDED`/`MAIN` only buys compression attempts that will not compress.
3. Prefer `halfvec` in the table to shrink the working set, but measure recall@k with exact vs approximate before going live; "feels the same" is not acceptable.
4. When vector queries are the main load, evaluate `STORAGE PLAIN` (often paired with halfvec); when non-vector reads/updates dominate, PLAIN's one-row-per-page cost may be the more expensive side.
5. At 3072 dimensions and up: `vector` cannot build HNSW (2000 limit) — use `halfvec` (4000 limit) or binary quantization plus re-rank.
6. Read buffer counts in `EXPLAIN (ANALYZE, BUFFERS)`, not just elapsed time. If exact search does not go parallel, suspect planner underestimation of out-of-line size first.
7. Results shrinking under filters: confirm your pgvector version and `hnsw.iterative_scan` setting, and evaluate partial indexes / partitioning.
8. Index builds: load data first, then build; give `maintenance_work_mem` enough room to build the graph in memory (without eating all server memory), and use `CREATE INDEX CONCURRENTLY` in production.

## Closing

Half of pgvector performance is not the graph algorithm — it is where the vector lives. A 1536-dim vector is a 6 KB large column, and its interaction with TOAST, the planner, and the buffer cache decides the part of the cost that no amount of HNSW tuning can buy back. Pick the storage combination first, measure recall and buffers on your own data, and only then tune `ef_search`. Do not do it in the reverse order.

Reference: [official pgvector documentation](https://github.com/pgvector/pgvector) (Storing / Performance / Troubleshooting / Reference sections).
