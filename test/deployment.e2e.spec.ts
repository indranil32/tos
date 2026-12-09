import { INestApplication } from '@nestjs/common';
import { container, createApp, expectOk, provisionTenant } from './support/harness';

/** Shift plans, equipment and gang deployment, hourly capacity and deployment-aware dispatch. */
describe('Equipment and shift deployment', () => {
  let app: INestApplication;
  let t: Awaited<ReturnType<typeof provisionTenant>>;
  let planner: any;
  let op: any;
  let visitId: string;
  const H = 3_600_000;
  // A shift that started an hour ago and runs 10 hours, so "now" is inside it whatever time the test runs (facility is UTC).
  const start = new Date(Math.floor(Date.now() / H) * H - H);
  const hhmm = (d: Date) => d.toISOString().slice(11, 16);
  const day = start.toISOString().slice(0, 10);
  const nextDay = new Date(start.getTime() + 24 * H).toISOString().slice(0, 10);
  const units = Array.from({ length: 40 }, (_, i) => container('DPLU', 700001 + i));
  let plan: any;

  beforeAll(async () => {
    app = await createApp();
    t = await provisionTenant(app);
    planner = await t.as(['tos:planner']);
    op = await t.as(['tos:operator']);
    const admin = t.admin;
    await expectOk(admin.post('/v1/equipment-pools', { code: 'TTS', name: 'Trucks' }));
    for (const e of [
      { code: 'QC1', kind: 'QC' }, { code: 'QC2', kind: 'QC' }, { code: 'RTG1', kind: 'RTG', movesPerHour: 30 },
      { code: 'TT1', kind: 'TT', pool: 'TTS' }, { code: 'TT2', kind: 'TT', pool: 'TTS' },
    ]) await expectOk(admin.post('/v1/equipment', e));
    await expectOk(planner.post('/v1/shifts', { code: 'A', name: 'Shift A', startsAt: hhmm(start), endsAt: hhmm(new Date(start.getTime() + 10 * H)) }));
    await expectOk(planner.post('/v1/shifts', { code: 'N', name: 'Night', startsAt: '18:00', endsAt: '06:00' }));
    await expectOk(planner.post('/v1/gangs', { code: 'G1', name: 'Gang 1', members: ['Ali', 'Ravi'] }));
    await expectOk(planner.post('/v1/vessels', { imo: '9500011', name: 'DEPLOY STAR' }));
    visitId = (await expectOk(planner.post('/v1/visits', {
      visitRef: 'DPL-01', imo: '9500011', lineOperator: 'MSC', voyageOut: 'D01E',
      eta: new Date(Date.now() - H).toISOString(), etd: new Date(Date.now() + 4 * H).toISOString(),
    }))).body.id;
    await expectOk(planner.post(`/v1/visits/${visitId}/load-lists`, {
      items: units.map((u) => ({ move: 'LOAD', unitRef: u, isoType: '22G1', grossWeightKg: 15000, pod: 'SGSIN' })),
    }));
    await expectOk(planner.post('/v1/work-queues', { code: 'V-QC1', name: 'DPL-01 bay 1', powKind: 'VESSEL', visitId, equipment: 'QC1' }));
    const moves = (await expectOk(planner.get(`/v1/visits/${visitId}/moves`))).body;
    await expectOk(planner.post('/v1/work-queues/V-QC1/instructions', { instructionIds: moves.map((m: { id: string }) => m.id) }));
  });
  afterAll(async () => app.close());

  it('creates dated shift plans in the facility time zone, once per shift and day', async () => {
    plan = (await expectOk(planner.post('/v1/shift-plans', { shift: 'A', date: day }))).body;
    expect(plan).toMatchObject({ shift: 'A', workDate: day, status: 'DRAFT', version: 0, deployments: [] });
    expect(new Date(plan.startsAt).toISOString()).toBe(start.toISOString());
    const night = (await expectOk(planner.post('/v1/shift-plans', { shift: 'N', date: day }))).body;
    expect(new Date(night.endsAt).toISOString()).toBe(`${nextDay}T06:00:00.000Z`); // ends the next morning
    const dup = await planner.post('/v1/shift-plans', { shift: 'A', date: day });
    expect(dup.status).toBe(409);
    expect(dup.body.title).toBe('plan_exists');
    const listed = (await expectOk(planner.get(`/v1/shift-plans?from=${day}&to=${nextDay}`))).body;
    expect(listed.map((p: { shift: string }) => p.shift)).toEqual(expect.arrayContaining(['A', 'N']));
  });

  it('deploys machines and gangs, refusing double bookings, stale versions and times outside the shift', async () => {
    plan = (await expectOk(planner.post(`/v1/shift-plans/${plan.id}/deployments`, { equipment: 'QC1', workQueue: 'V-QC1', gang: 'G1', operator: 'Ali', planVersion: 0 }))).body;
    expect(plan.version).toBe(1);
    expect(plan.deployments[0]).toMatchObject({ equipment: 'QC1', workQueue: 'V-QC1', visitRef: 'DPL-01', gang: 'G1', effectiveRate: 25, group: 'QUAY' });
    const stale = await planner.post(`/v1/shift-plans/${plan.id}/deployments`, { equipment: 'RTG1', planVersion: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body.title).toBe('stale_plan');
    const twice = await planner.post(`/v1/shift-plans/${plan.id}/deployments`, {
      equipment: 'QC1', from: new Date(start.getTime() + 2 * H).toISOString(), to: new Date(start.getTime() + 3 * H).toISOString(),
    });
    expect(twice.status).toBe(409);
    expect(twice.body.title).toBe('equipment_double_booked');
    const gang = await planner.post(`/v1/shift-plans/${plan.id}/deployments`, { equipment: 'QC2', gang: 'G1' });
    expect(gang.body.title).toBe('gang_double_booked');
    const outside = await planner.post(`/v1/shift-plans/${plan.id}/deployments`, { equipment: 'RTG1', to: new Date(start.getTime() + 11 * H).toISOString() });
    expect(outside.status).toBe(422);
    plan = (await expectOk(planner.post(`/v1/shift-plans/${plan.id}/deployments`, { equipment: 'RTG1' }))).body;
    expect(plan.deployments.find((d: { equipment: string }) => d.equipment === 'RTG1').effectiveRate).toBe(30);
  });

  it('lets only one of two planners deploy the same machine at the same time', async () => {
    const other = await t.as(['tos:planner']);
    const body = { equipment: 'TT1', from: new Date(start.getTime() + H).toISOString(), to: new Date(start.getTime() + 3 * H).toISOString() };
    const results = await Promise.all([planner.post(`/v1/shift-plans/${plan.id}/deployments`, body), other.post(`/v1/shift-plans/${plan.id}/deployments`, body)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    plan = (await expectOk(planner.get(`/v1/shift-plans/${plan.id}`))).body;
    expect(plan.deployments.filter((d: { equipment: string }) => d.equipment === 'TT1')).toHaveLength(1);
  });

  it('copies a plan to the next day, shifted by a day', async () => {
    const next = (await expectOk(planner.post('/v1/shift-plans', { shift: 'A', date: nextDay }))).body;
    const copied = (await expectOk(planner.post(`/v1/shift-plans/${next.id}/copy`, { fromPlanId: plan.id, planVersion: 0 }))).body;
    expect(copied.deployments).toHaveLength(plan.deployments.length);
    const qc = copied.deployments.find((d: { equipment: string }) => d.equipment === 'QC1');
    expect(Date.parse(qc.from) - Date.parse(plan.deployments.find((d: { equipment: string }) => d.equipment === 'QC1').from)).toBe(24 * H);
    expect(qc).toMatchObject({ gang: 'G1', operator: 'Ali', workQueue: 'V-QC1' });
  });

  it('shows hourly capacity against demand and when each call finishes', async () => {
    const cap = (await expectOk(planner.get('/v1/capacity?hours=6'))).body;
    expect(cap.rows).toHaveLength(6);
    const quayDemand = cap.rows.reduce((s: number, r: any) => s + r.cells.QUAY.demand, 0);
    expect(Math.round(quayDemand)).toBe(40); // 40 loads spread over the four hours left before ETD
    expect(cap.rows[1].cells.QUAY.capacity).toBe(25);
    expect(cap.rows[1].cells.YARD.capacity).toBe(30);
    const v = cap.vessels.find((x: { visitRef: string }) => x.visitRef === 'DPL-01');
    expect(v).toMatchObject({ remaining: 40, deployedRate: 25, late: false });
    // The outlook sees deployments beyond the window on screen.
    const short = (await expectOk(planner.get(`/v1/capacity?hours=1&from=${encodeURIComponent(new Date(Date.now() - 5 * H).toISOString())}`))).body;
    expect(short.vessels.find((x: { visitRef: string }) => x.visitRef === 'DPL-01')).toMatchObject({ deployedRate: 25, late: false });
    // QC1 breaks down: its capacity drops out and the call is now late.
    await expectOk(op.post('/v1/equipment/QC1/status', { status: 'BREAKDOWN', reason: 'spreader' }));
    const down = (await expectOk(planner.get('/v1/capacity?hours=6'))).body;
    expect(down.rows[1].cells.QUAY.capacity).toBe(0);
    expect(down.vessels.find((x: { visitRef: string }) => x.visitRef === 'DPL-01').late).toBe(true);
    expect(down.warnings.map((w: { kind: string }) => w.kind)).toContain('machine_unavailable');
    await expectOk(op.post('/v1/equipment/QC1/status', { status: 'IDLE' }));
  });

  it('sends a machine to the queue it is deployed on once the plan is published', async () => {
    await expectOk(op.post('/v1/equipment/QC2/status', { status: 'IDLE' }));
    plan = (await expectOk(planner.post(`/v1/shift-plans/${plan.id}/deployments`, { equipment: 'QC2', workQueue: 'V-QC1', planVersion: plan.version }))).body;
    expect((await expectOk(op.post('/v1/dispatch/next', { equipment: 'QC2' }))).body.job).toBeNull(); // draft: not yet
    plan = (await expectOk(planner.post(`/v1/shift-plans/${plan.id}/publish`, { planVersion: plan.version }))).body;
    expect(plan.status).toBe('PUBLISHED');
    const job = (await expectOk(op.post('/v1/dispatch/next', { equipment: 'QC2' }))).body.job;
    expect(job).toMatchObject({ queue: 'V-QC1', moveKind: 'LOAD' });
    const closed = (await expectOk(planner.post(`/v1/shift-plans/${plan.id}/close`, {}))).body;
    expect(closed.status).toBe('CLOSED');
    const late = await planner.post(`/v1/shift-plans/${plan.id}/deployments`, { equipment: 'TT2' });
    expect(late.body.title).toBe('plan_closed');
  });
});
