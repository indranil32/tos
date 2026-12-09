import { INestApplication } from '@nestjs/common';
import { Client } from 'pg';
import { container, createApp, expectOk, provisionTenant } from './support/harness';
import { DatabaseService } from '../src/platform/db/database.service';
import { MaintenanceService } from '../src/platform/db/maintenance.service';

/** Database-level guarantees: time-ordered ids, partition security and upkeep, invariants, lock timeouts. */
describe('Database design', () => {
  let app: INestApplication;
  let a: Awaited<ReturnType<typeof provisionTenant>>;
  let b: Awaited<ReturnType<typeof provisionTenant>>;
  let tenantA: string;
  let tenantB: string;

  const asApp = async (tenantId: string, fn: (c: Client) => Promise<void>) => {
    const c = new Client({ connectionString: process.env.APP_DATABASE_URL });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      await fn(c);
      await c.query('ROLLBACK');
    } finally {
      await c.end();
    }
  };

  beforeAll(async () => {
    process.env.DB_LOCK_TIMEOUT_MS = '300';
    app = await createApp();
    a = await provisionTenant(app);
    b = await provisionTenant(app);
    const db = app.get(DatabaseService);
    tenantA = (await db.platformTx((tx) => tx.one('SELECT id FROM tenants WHERE code = $1', [a.code])))!.id;
    tenantB = (await db.platformTx((tx) => tx.one('SELECT id FROM tenants WHERE code = $1', [b.code])))!.id;
  });
  afterAll(async () => {
    delete process.env.DB_LOCK_TIMEOUT_MS;
    await app.close();
  });

  it('issues time-ordered version-7 UUIDs for high-volume tables', async () => {
    const db = app.get(DatabaseService);
    const ids = await db.platformTx(async (tx) => {
      const out: string[] = [];
      for (let i = 0; i < 5; i++) {
        out.push((await tx.one<{ id: string }>('SELECT uuid_v7() AS id'))!.id);
        await tx.exec('SELECT pg_sleep(0.002)');
      }
      return out;
    });
    expect(ids.every((id) => id[14] === '7' && '89ab'.includes(id[19]))).toBe(true);
    expect([...ids].sort()).toEqual(ids);
    const planner = await a.as(['tos:planner']);
    await expectOk(planner.post('/v1/vessels', { imo: '9300001', name: 'UUID STAR' }));
    const v = await expectOk(planner.post('/v1/visits', { visitRef: 'DB-01', imo: '9300001' }));
    expect(v.body.id[14]).toBe('7');
  });

  it('keeps the monthly partitions ahead and refuses to manage other tables', async () => {
    const db = app.get(DatabaseService);
    await app.get(MaintenanceService).ensurePartitions();
    const month = (offset: number) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + offset); return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`; };
    for (const t of ['outbox_events', 'edi_messages', 'equipment_status_log']) {
      for (const m of [0, 1, 3]) {
        const r = await db.platformTx((tx) => tx.one('SELECT to_regclass($1) AS r', [`${t}_${month(m)}`]));
        expect(r!.r).not.toBeNull();
      }
    }
    await expect(db.platformTx((tx) => tx.one("SELECT ensure_month_partitions('units'::regclass)"))).rejects.toThrow(/not a managed/);
  });

  it('keeps a partition read directly as tenant-isolated as its parent', async () => {
    await expectOk(a.admin.post('/v1/equipment', { code: 'PA1', kind: 'RS' }));
    await expectOk(b.admin.post('/v1/equipment', { code: 'PB1', kind: 'RS' }));
    const d = new Date();
    const part = `outbox_events_${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    await asApp(tenantA, async (c) => {
      const viaParent = await c.query(`SELECT DISTINCT tenant_id FROM outbox_events`);
      const direct = await c.query(`SELECT DISTINCT tenant_id FROM ${part}`);
      expect(viaParent.rows.map((r) => r.tenant_id)).toEqual([tenantA]);
      expect(direct.rows.map((r) => r.tenant_id)).toEqual([tenantA]);
      await expect(c.query(`INSERT INTO ${part} (tenant_id, event_type, aggregate_type, aggregate_id, payload) VALUES ($1, 'x', 'x', gen_random_uuid(), '{}')`, [tenantB]))
        .rejects.toThrow(/row-level security/);
    });
  });

  it('enforces the move invariants in the database itself', async () => {
    const planner = await a.as(['tos:planner']);
    await expectOk(planner.post('/v1/vessels', { imo: '9300002', name: 'INVARIANT' }));
    const visit = (await expectOk(planner.post('/v1/visits', { visitRef: 'DB-02', imo: '9300002' }))).body.id;
    const box = container('DBIU', 900001);
    await expectOk(planner.post(`/v1/visits/${visit}/load-lists`, { items: [{ move: 'DISCHARGE', unitRef: box, isoType: '22G1', grossWeightKg: 10000 }] }));
    await asApp(tenantA, async (c) => {
      const w = (await c.query(`SELECT facility_id, unit_id FROM work_instructions WHERE visit_id = $1`, [visit])).rows[0];
      await expect(c.query(
        `INSERT INTO work_instructions (tenant_id, facility_id, unit_id, visit_id, move_kind) VALUES ($1,$2,$3,$4,'DISCHARGE')`,
        [tenantA, w.facility_id, w.unit_id, visit],
      )).rejects.toThrow(/wi_one_open_vessel_move/);
    });
    await asApp(tenantA, async (c) => {
      const w = (await c.query(`SELECT facility_id, unit_id FROM work_instructions WHERE visit_id = $1`, [visit])).rows[0];
      await expect(c.query(
        `INSERT INTO work_instructions (tenant_id, facility_id, unit_id, visit_id, move_kind) VALUES ($1,$2,$3,$4,'RESTOW')`,
        [tenantA, w.facility_id, w.unit_id, visit],
      )).rejects.toThrow(/wi_restow_subject/);
    });
  });

  it('answers "busy" quickly when another transaction holds the lock', async () => {
    const op = await a.as(['tos:operator']);
    await expectOk(a.admin.post('/v1/equipment', { code: 'LCK1', kind: 'RS' }));
    const holder = new Client({ connectionString: process.env.APP_DATABASE_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
      await holder.query(`SELECT id FROM equipment WHERE code = 'LCK1' FOR UPDATE`);
      const t0 = Date.now();
      const r = await op.post('/v1/equipment/LCK1/status', { status: 'IDLE' });
      expect(r.status).toBe(409);
      expect(r.body.title).toBe('busy');
      expect(Date.now() - t0).toBeLessThan(3000);
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
    await expectOk(op.post('/v1/equipment/LCK1/status', { status: 'IDLE' }));
  });

  it('pages the event feed newest first by key, not by offset', async () => {
    const viewer = await a.as(['tos:viewer']);
    const first = (await expectOk(viewer.get('/v1/events?newest=true&limit=2'))).body;
    expect(first.events).toHaveLength(2);
    expect(first.events[0].id).toBeGreaterThan(first.events[1].id);
    const next = (await expectOk(viewer.get(`/v1/events?before=${first.nextBefore}&limit=2`))).body;
    expect(next.events[0].id).toBeLessThan(first.events[1].id);
  });
});
