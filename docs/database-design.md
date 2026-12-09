# Database design

The TOS keeps highly related operational data (units, moves, vessel calls, yard slots, gate visits, charges, events) for many tenants and facilities, and must stay fast and correct at millions of rows per table. These are the rules every migration and query follows. `scripts/scale-test.mjs` checks them in CI.

## 1. One source of truth, normalised

- **Third normal form for operational data.** A fact lives in one row: a unit's position is on `units`, a move's state is on `work_instructions`, and a vessel cell occupied after this port is derived from the bay plan plus the moves, never copied.
- **Denormalise only where history must stay true**, such as charges, which keep the tariff rate in force when they were raised.
- **Every relationship is a foreign key.** Lookups are tables (`partners`, `berths`, `yard_blocks`), and fixed vocabularies are `CHECK` constraints, so bad data cannot be written by any client.
- **Units belong to one facility.** Facilities belong to one tenant, and `tenant_id` sits on every tenant-owned row for row-level security.

## 2. Keys

- **UUIDv7 primary keys** (`uuid_v7()`, migration 009) on high-volume tables: `units`, `work_instructions`, `gate_transactions`, `charges`, `edi_messages` and others.
  - Ids are globally unique, which matters for multi-site sync and merging data from on-prem sites, and need no central sequence.
  - The timestamp prefix makes inserts append to the right edge of the index, instead of scattering random v4 UUIDs across millions of index pages.
- **`bigint` sequence ids** for strictly ordered streams (`outbox_events`), because consumers page by id.
- **Natural keys as unique constraints scoped to their parent**, for example `(facility_id, code)` for blocks and machines, and `(tenant_id, imo)` for vessels.

## 3. Constraints the database enforces

Application code checks these rules under row locks. The database guarantees them as well, so a bug, a forgotten lock or a direct SQL fix cannot break them. These are the "partial unique" invariants:

| Index | Guarantees |
|---|---|
| `units_active_ref` | one live record per container number per facility |
| `units_yard_slot` | one unit per yard slot |
| `wi_one_open_vessel_move` | one open discharge or load per unit per call |
| `wi_one_open_yard_move` | one open yard move per unit |
| `wi_one_load_per_cell` | one planned load per vessel cell |
| `wi_one_restow` | one restow move per bay-plan cell |
| `wi_one_job_per_machine` | a machine holds one job at a time |
| `wi_restow_subject` (check) | a restow is a cell's move, every other move a unit's |

A violation returns 409 with a readable message (`src/platform/errors.ts`).

## 4. Indexes

- **Every foreign key has an index.** PostgreSQL does not create them, and without one every join and every parent delete scans the child table.
- **Composite indexes lead with `facility_id`,** because nearly every operational query filters by facility. One facility belongs to one tenant, so this also covers the row-level-security filter.
- **Partial indexes on live rows.** Operations read a small, hot subset of tables that grow forever. Indexes on that subset stay small however much history accumulates:
  - `units_in_yard`, `units_live_state` (`WHERE state <> 'DEPARTED'`)
  - `wi_open` (`WHERE status IN ('PLANNED','DISPATCHED','IN_PROGRESS')`)
  - `visits_open`, `queues_active`
- **Indexes match the sort order of the screen that uses them,** for example `(facility_id, created_at DESC)` for logs. The first page is then read straight from the index, with no sort.
- **Expressions in `WHERE` clauses must not hide columns from indexes.** No functions on indexed columns in hot queries; parse in the application or store a column.

## 5. Large append-only tables

`outbox_events`, `edi_messages` and `equipment_status_log` only grow, so they are **range-partitioned by month** on the insertion time. Insertion time is used, not the business time, which can be backdated.

- **Each month's indexes stay small.** Queries with a time filter skip other months, and a whole month can be archived and dropped in one cheap operation instead of a huge `DELETE`.
- **`ensure_month_partitions()` creates partitions ahead.** The API calls it at start-up and every 12 hours (`MaintenanceService`). A `DEFAULT` partition means an insert never fails.
- **Every partition carries the same row-level-security policy as its parent,** so reading a partition directly is as isolated as reading the parent.
- **Retention is a policy decision per tenant** (for example 24 months online, then archive). The tracker logs it.

`gate_transactions`, `charges` and `work_instructions` are business records with foreign keys pointing at them. They stay unpartitioned and rely on partial and composite indexes. They will be partitioned by facility and year if a single facility passes about 50 million rows.

## 6. Concurrency and consistency

- **One transaction per business change,** with every write and its event committed together (transactional outbox).
- **Shared resources are locked while they change:** yard blocks, the vessel visit's plan and machines (`SELECT … FOR UPDATE`, `SKIP LOCKED` in dispatch). Checks then run against the data under the lock.
- **Optimistic versions** where people edit plans: the vessel `plan_version`, and a `version` on work instructions. A stale save is refused with "refresh and try again".
- **Idempotency keys** (`Idempotency-Key` header) are recorded in the same transaction as the change. A retried request after a network failure gets the stored answer; it never repeats the change.
- **Limits on every transaction:** `lock_timeout` 5 s, `statement_timeout` 30 s and an idle-in-transaction timeout. A blocked or runaway request fails fast with 409 "busy" or 503 "timeout" instead of holding connections and stalling the terminal.
- **Row-level security** (`FORCE`) on every tenant table. The application role is never a table owner.

## 7. Queries

- **Keyset pagination** (`WHERE id < :last ORDER BY id DESC LIMIT n`), never `OFFSET`, which gets slower with every page.
- **No `SELECT *`** in application code; return only the columns the screen needs.
- **Explicit types on parameters used in arithmetic or comparisons** (`$1::numeric`, `$2::timestamptz`).
- **Large result sets are computed in SQL** (`count`, `sum`, `FILTER`), not fetched and counted in the application.
- **Every new hot query is added to `scripts/scale-test.mjs`** with its time budget.

## 8. Scale test

`SCALE_UNITS=1000000 node scripts/scale-test.mjs` builds, in SQL:
- 1 million units, about 95% of them history;
- a full yard of 40,000 units;
- 3 million moves, 2 million events and a million gate transactions;
- a second tenant.

It then runs the hot queries as the application role, with row-level security on, under `EXPLAIN ANALYZE`. Results on a laptop-class machine:

| Query | Time |
|---|---|
| unit by number | 0.3 ms |
| next job for a crane | 8.5 ms |
| a vessel call's moves | 11 ms |
| event feed page | 0.5 ms |
| gate log page | 3 ms |
| whole yard picture for the allocator (40,000 units) | 27 ms |

A query that scans a large table sequentially, or exceeds its budget, fails the run. CI runs it at 200,000 units on every push.
