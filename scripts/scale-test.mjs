#!/usr/bin/env node
/**
 * Scale test for the database design: builds a large tenant in SQL, then runs the hot queries of the TOS
 * as the application role (row-level security on) with EXPLAIN ANALYZE. A query fails the run if it scans a
 * large table sequentially or exceeds its time budget.
 *
 *   OWNER_DATABASE_URL=... APP_DATABASE_URL=... SCALE_UNITS=1000000 node scripts/scale-test.mjs
 *
 * Data for SCALE_UNITS units: ~95% history (departed), a full yard of up to 48,000 units, 3 moves per unit
 * (20,000 open for a working call), 2 events and 1 gate transaction per unit, plus a second tenant with
 * 20% as many units so tenant filtering is exercised. CI runs it with SCALE_UNITS=200000.
 */
import pg from 'pg';

const OWNER = process.env.OWNER_DATABASE_URL ?? process.env.TEST_OWNER_DATABASE_URL;
const APP = process.env.APP_DATABASE_URL ?? process.env.TEST_APP_DATABASE_URL;
const N = Number(process.env.SCALE_UNITS ?? 1_000_000);
if (!OWNER || !APP) {
  console.error('Set OWNER_DATABASE_URL and APP_DATABASE_URL');
  process.exit(2);
}
const BIG = /^(units|work_instructions|outbox_events.*|gate_transactions|charges|edi_messages.*)$/;
const t0 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const owner = new pg.Client({ connectionString: OWNER });
await owner.connect();
const q = (sql, params) => owner.query(sql, params);

async function buildTenant(code, units, withYard) {
  const tenant = (await q(`INSERT INTO tenants (code, name, oidc_issuer) VALUES ($1, $1, $2) RETURNING id`, [code, `https://scale.test/realms/${code}`])).rows[0].id;
  await q(`SELECT set_config('app.tenant_id', $1, false)`, [tenant]);
  const complex = (await q(`INSERT INTO complexes (tenant_id, code, name) VALUES ($1, 'C', 'Complex') RETURNING id`, [tenant])).rows[0].id;
  const facility = (await q(`INSERT INTO facilities (tenant_id, complex_id, code, name, unlocode) VALUES ($1, $2, 'SC1', 'Scale terminal', 'AEKHL') RETURNING id`, [tenant, complex])).rows[0].id;
  const yard = (await q(`INSERT INTO yards (tenant_id, facility_id, code, name) VALUES ($1, $2, 'Y1', 'Yard') RETURNING id`, [tenant, facility])).rows[0].id;
  await q(`INSERT INTO yard_blocks (tenant_id, yard_id, code, block_type, bays, rows_count, tiers)
           SELECT $1, $2, 'B' || g, 'CONTAINER_STACK', 40, 6, 5 FROM generate_series(1, 40) g`, [tenant, yard]);
  await q(`INSERT INTO partners (tenant_id, code, name, roles) SELECT $1, 'L' || g, 'Line ' || g, '{LINE}' FROM generate_series(1, 5) g`, [tenant]);
  const vessel = (await q(`INSERT INTO vessels (tenant_id, imo, name) VALUES ($1, '9000001', 'SCALE') RETURNING id`, [tenant])).rows[0].id;
  // 200 calls; the last one is working.
  await q(`INSERT INTO vessel_visits (tenant_id, facility_id, vessel_id, visit_ref, phase, ata, atd)
           SELECT $1, $2, $3, 'V' || g, CASE WHEN g = 200 THEN 'WORKING' ELSE 'DEPARTED' END,
                  now() - (200 - g) * interval '2 days', CASE WHEN g = 200 THEN NULL ELSE now() - (200 - g) * interval '2 days' + interval '1 day' END
             FROM generate_series(1, 200) g`, [tenant, facility, vessel]);

  const inYard = withYard ? Math.min(48_000, Math.floor(units * 0.04)) : Math.floor(units * 0.04);
  const advised = Math.floor(units * 0.01);
  log(`${code}: ${units} units (${inYard} in yard, ${advised} advised)`);
  for (let start = 1; start <= units; start += 250_000) {
    const end = Math.min(units, start + 249_999);
    await q(`
      INSERT INTO units (tenant_id, facility_id, cargo_kind, unit_ref, iso_type, freight_kind, category, gross_weight_kg, line_operator_id,
                         visit_in_id, state, yard_block_id, yard_position, time_in, time_out)
      SELECT $1, $2, 'CONTAINER', 'SCLU' || lpad(g::text, 7, '0'), CASE WHEN g % 3 = 0 THEN '42G1' ELSE '22G1' END, 'FCL',
             CASE WHEN g % 2 = 0 THEN 'IMPORT' ELSE 'EXPORT' END, 8000 + (g % 20) * 1000,
             (SELECT id FROM partners WHERE code = 'L' || (1 + g % 5)),
             (SELECT id FROM vessel_visits WHERE visit_ref = 'V' || (1 + g % 200)),
             CASE WHEN g <= $3 THEN 'IN_YARD' WHEN g <= $3 + $4 THEN 'ADVISED' ELSE 'DEPARTED' END,
             CASE WHEN g <= $3 THEN (SELECT b.id FROM yard_blocks b JOIN yards y ON y.id = b.yard_id WHERE y.facility_id = $2 AND b.code = 'B' || (1 + (g - 1) / 1200)) END,
             CASE WHEN g <= $3 THEN 'B' || (1 + (g - 1) / 1200) || '-' || lpad((1 + ((g - 1) % 1200) / 30)::text, 2, '0') || '-'
                                     || lpad((1 + ((g - 1) % 30) / 5)::text, 2, '0') || '-' || (1 + (g - 1) % 5) END,
             now() - (g % 700) * interval '1 day',
             CASE WHEN g > $3 + $4 THEN now() - (g % 700) * interval '1 day' + interval '5 days' END
        FROM generate_series($5::int, $6::int) g`, [tenant, facility, inYard, advised, start, end]);
    log(`  units ${end}`);
  }
  if (withYard) {
    // 3 moves per unit: history, plus 20,000 open moves on the working call in 4 crane queues.
    for (let k = 0; k < 3; k++) {
      await q(`
        INSERT INTO work_instructions (tenant_id, facility_id, unit_id, visit_id, move_kind, status, completed_at, created_at, from_position, to_position)
        SELECT $1, $2, u.id, u.visit_in_id, (ARRAY['DISCHARGE','YARD_SHIFT','HOUSEKEEPING'])[$3 + 1], 'COMPLETED', u.time_in, u.time_in, 'X', 'Y'
          FROM units u WHERE u.tenant_id = $1 AND (u.state = 'DEPARTED' OR $3 = 0)`, [tenant, facility, k]);
      log(`  moves pass ${k + 1}`);
    }
    const working = (await q(`SELECT id FROM vessel_visits WHERE tenant_id = $1 AND visit_ref = 'V200'`, [tenant])).rows[0].id;
    await q(`INSERT INTO equipment (tenant_id, facility_id, code, kind, status) SELECT $1, $2, 'QC' || g, 'QC', 'IDLE' FROM generate_series(1, 4) g`, [tenant, facility]);
    await q(`INSERT INTO work_queues (tenant_id, facility_id, code, name, pow_kind, visit_id, equipment_id, priority)
             SELECT $1, $2, 'Q' || g, 'Crane ' || g, 'VESSEL', $3, (SELECT id FROM equipment WHERE code = 'QC' || g AND facility_id = $2), 10
               FROM generate_series(1, 4) g`, [tenant, facility, working]);
    await q(`
      INSERT INTO work_instructions (tenant_id, facility_id, unit_id, visit_id, move_kind, status, work_queue_id, sequence, planned_position)
      SELECT $1, $2, u.id, $3, 'LOAD', 'PLANNED', (SELECT id FROM work_queues WHERE facility_id = $2 AND code = 'Q' || (1 + rn % 4)), rn,
             lpad((1 + ((rn - 1) % 50) * 2)::text, 3, '0') || lpad((1 + ((rn - 1) / 50) % 80)::text, 2, '0') || lpad((82 + ((rn - 1) / 4000) * 2)::text, 2, '0')
        FROM (SELECT id, row_number() OVER () AS rn FROM units WHERE tenant_id = $1 AND state = 'IN_YARD' LIMIT 20000) u`, [tenant, facility, working]);
    log('  open moves 20000');
    await q(`INSERT INTO gate_transactions (tenant_id, facility_id, direction, unit_id, unit_ref, status, created_at)
             SELECT $1, $2, CASE WHEN u.category = 'EXPORT' THEN 'IN' ELSE 'OUT' END, u.id, u.unit_ref, 'COMPLETED', u.time_in
               FROM units u WHERE u.tenant_id = $1`, [tenant, facility]);
    log('  gate transactions');
    for (let k = 0; k < 2; k++) {
      await q(`ALTER TABLE outbox_events DISABLE TRIGGER outbox_notify`);
      await q(`INSERT INTO outbox_events (tenant_id, facility_id, event_type, aggregate_type, aggregate_id, payload, occurred_at, created_at)
               SELECT $1, $2, 'unit.moved', 'unit', u.id, jsonb_build_object('unitRef', u.unit_ref), u.time_in, now() - (random() * 60) * interval '1 day'
                 FROM units u WHERE u.tenant_id = $1`, [tenant, facility]);
      await q(`ALTER TABLE outbox_events ENABLE TRIGGER outbox_notify`);
      log(`  events pass ${k + 1}`);
    }
  }
  return { tenant, facility };
}

const suffix = Math.random().toString(36).slice(2, 7);
const main = await buildTenant(`scale-${suffix}`, N, true);
await buildTenant(`scale-other-${suffix}`, Math.floor(N / 5), false);
await q(`SELECT ensure_month_partitions(t::regclass, 3, 3) FROM unnest(ARRAY['outbox_events','edi_messages','equipment_status_log']) t`);
log('ANALYZE');
await q('ANALYZE');
await owner.end();

// ---- Hot queries, as the app role with the tenant set (row-level security applies) ----------------------
const app = new pg.Client({ connectionString: APP });
await app.connect();
await app.query('BEGIN');
await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [main.tenant]);
const one = async (sql, p) => (await app.query(sql, p)).rows[0];
const f = main.facility;
const someRef = (await one(`SELECT unit_ref FROM units WHERE facility_id = $1 AND state = 'IN_YARD' LIMIT 1`, [f])).unit_ref;
const someUnit = (await one(`SELECT id FROM units WHERE facility_id = $1 AND state = 'DEPARTED' LIMIT 1`, [f])).id;
const visit = (await one(`SELECT id FROM vessel_visits WHERE facility_id = $1 AND visit_ref = 'V200'`, [f])).id;
const qc = (await one(`SELECT id FROM equipment WHERE facility_id = $1 AND code = 'QC1'`, [f])).id;
const maxEvent = Number((await one(`SELECT max(id) AS m FROM outbox_events`)).m);

const checks = [
  ['unit by number (gate, EDI, search)', `SELECT id, state FROM units WHERE facility_id = $1 AND unit_ref = $2 AND state <> 'DEPARTED'`, [f, someRef], 20],
  ['yard picture for the allocator (all units in yard)', `SELECT u.id, u.yard_block_id, u.yard_position, u.iso_type FROM units u WHERE u.facility_id = $1 AND u.state = 'IN_YARD' AND u.cargo_kind = 'CONTAINER' AND u.yard_block_id IS NOT NULL`, [f], 500],
  ['live units list, newest first', `SELECT id, unit_ref, state, time_in FROM units WHERE facility_id = $1 AND state <> 'DEPARTED' ORDER BY time_in DESC LIMIT 500`, [f], 50],
  ['history of one unit (moves)', `SELECT id, move_kind, status FROM work_instructions WHERE unit_id = $1`, [someUnit], 20],
  ['moves of a vessel call', `SELECT count(*) FROM work_instructions WHERE visit_id = $1 AND move_kind = 'LOAD' AND status = 'PLANNED'`, [visit], 200],
  ['dispatch: next job for a crane', `SELECT w.id FROM work_instructions w JOIN work_queues q ON q.id = w.work_queue_id
      WHERE q.facility_id = $1 AND q.status = 'ACTIVE' AND w.status = 'PLANNED' AND (q.equipment_id = $2)
      ORDER BY q.priority, q.created_at, w.sequence NULLS LAST, w.created_at LIMIT 1 FOR UPDATE OF w SKIP LOCKED`, [f, qc], 50],
  ['open moves of the facility', `SELECT id FROM work_instructions WHERE facility_id = $1 AND status IN ('PLANNED','DISPATCHED','IN_PROGRESS') ORDER BY created_at DESC LIMIT 500`, [f], 50],
  ['event feed, newest page', `SELECT id, event_type FROM outbox_events ORDER BY id DESC LIMIT 500`, [], 100],
  ['live stream catch-up after an id', `SELECT id FROM outbox_events WHERE id > $1 ORDER BY id LIMIT 500`, [maxEvent - 400], 50],
  ['events of one unit', `SELECT id FROM outbox_events WHERE aggregate_id = $1 ORDER BY id`, [someUnit], 100],
  ['gate log, newest page', `SELECT id, unit_ref FROM gate_transactions WHERE facility_id = $1 ORDER BY created_at DESC LIMIT 500`, [f], 50],
  ['departed units, recent (reporting)', `SELECT id FROM units WHERE facility_id = $1 AND state = 'DEPARTED' ORDER BY time_out DESC LIMIT 500`, [f], 50],
];

function walk(node, out = []) {
  out.push(node);
  for (const c of node.Plans ?? []) walk(c, out);
  return out;
}

let failed = 0;
const rows = [];
for (const [name, sql, params, budgetMs] of checks) {
  const plan = (await app.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params)).rows[0]['QUERY PLAN'][0];
  const nodes = walk(plan.Plan);
  // A sequential scan of a large table fails the query; one over an empty or tiny partition (e.g. a future month)
  // costs nothing and is what the planner should do.
  const seq = nodes.filter((n) => n['Node Type'] === 'Seq Scan' && BIG.test(n['Relation Name'] ?? '')
    && (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1) + (n['Rows Removed by Filter'] ?? 0) > 1000);
  const ms = plan['Execution Time'];
  const ok = !seq.length && ms <= budgetMs;
  if (!ok) failed++;
  rows.push({
    query: name, ms: ms.toFixed(1), budget: budgetMs, rows: plan.Plan['Actual Rows'],
    access: [...new Set(nodes.filter((n) => n['Relation Name'] && (n['Actual Rows'] ?? 0) > 0).map((n) => `${n['Node Type'].replace(' Scan', '')}:${(n['Index Name'] ?? n['Relation Name']).replace(/_\d{6}/, '_<month>')}`))].slice(0, 3).join(' '),
    result: ok ? 'ok' : seq.length ? `SEQ SCAN ${[...new Set(seq.map((n) => n['Relation Name']))].join(',')}` : 'TOO SLOW',
  });
}
await app.query('ROLLBACK');
await app.end();

const counts = `${N.toLocaleString()} units, ~${(N * 3).toLocaleString()} moves, ~${(N * 2).toLocaleString()} events (+ second tenant)`;
console.log(`\nScale test: ${counts}`);
console.table(rows);
if (failed) {
  console.error(`${failed} hot quer${failed === 1 ? 'y' : 'ies'} failed`);
  process.exit(1);
}
console.log('All hot queries use indexes and stay within budget.');
