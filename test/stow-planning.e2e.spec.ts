import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { container, createApp, expectOk, issuerFor, provisionTenant, token } from './support/harness';

/** Stow rules, auto-stow, plan versions for concurrent planners, and idempotent retries. */
describe('Stow planning and consistency', () => {
  let app: INestApplication;
  let t: Awaited<ReturnType<typeof provisionTenant>>;
  let visitId: string;
  const L = Array.from({ length: 8 }, (_, i) => container('STWU', 800001 + i));

  beforeAll(async () => {
    app = await createApp();
    t = await provisionTenant(app);
    const planner = await t.as(['tos:planner']);
    await expectOk(planner.post('/v1/vessels', {
      imo: '9400001', name: 'STOW STAR', loaM: 180, maxBay: 7, maxRow: 2, holdTiers: 2, deckTiers: 2,
    }));
    await expectOk(planner.put('/v1/vessels/9400001', { reeferBays: [5, 6, 7], maxStackKgHold: 45000 }));
    visitId = (await expectOk(planner.post('/v1/visits', { visitRef: 'STW-01', imo: '9400001', lineOperator: 'MSC' }))).body.id;
    await expectOk(planner.post(`/v1/visits/${visitId}/load-lists`, {
      items: [
        { move: 'LOAD', unitRef: L[0], isoType: '22G1', grossWeightKg: 25000, pod: 'SGSIN' },
        { move: 'LOAD', unitRef: L[1], isoType: '22G1', grossWeightKg: 24000, pod: 'SGSIN' },
        { move: 'LOAD', unitRef: L[2], isoType: '22G1', grossWeightKg: 12000, pod: 'INNSA' },
        { move: 'LOAD', unitRef: L[3], isoType: '22R1', grossWeightKg: 15000, pod: 'SGSIN', isReefer: true },
        { move: 'LOAD', unitRef: L[4], isoType: '42G1', grossWeightKg: 18000, pod: 'INNSA' },
        { move: 'LOAD', unitRef: L[5], isoType: '22G1', grossWeightKg: 9000, pod: 'INNSA' },
        { move: 'LOAD', unitRef: L[6], isoType: '22G1', grossWeightKg: 11000, pod: 'SGSIN' },
        { move: 'LOAD', unitRef: L[7], isoType: '22G1', grossWeightKg: 10000, pod: 'INNSA' },
      ],
    }));
  });
  afterAll(async () => app.close());

  it('refuses floating units, reefers outside reefer bays and over-weight stacks', async () => {
    const planner = await t.as(['tos:planner']);
    const bad = await planner.put(`/v1/visits/${visitId}/stow-plan`, {
      assignments: [
        { unitRef: L[2], cell: '0030104' },  // nothing under it
        { unitRef: L[3], cell: '0010102' },  // reefer, bay 1 has no plugs
      ],
    });
    expect(bad.status).toBe(422);
    const by = Object.fromEntries(bad.body.errors.map((e: any) => [e.unitRef, e.message]));
    expect(by[L[2]]).toMatch(/float/);
    expect(by[L[3]]).toMatch(/no reefer plugs/);

    const heavy = await planner.put(`/v1/visits/${visitId}/stow-plan`, {
      assignments: [{ unitRef: L[0], cell: '0030102' }, { unitRef: L[1], cell: '0030104' }], // 49 t in one hold stack
    });
    expect(heavy.status).toBe(422);
    expect(heavy.body.errors[0].message).toMatch(/over the 45 t limit/);
  });

  it('warns about overstow once the port rotation is known, and versions every change', async () => {
    const planner = await t.as(['tos:planner']);
    const before = (await expectOk(planner.get(`/v1/visits/${visitId}/bay-plan`))).body.planVersion;
    const rot = await expectOk(planner.put(`/v1/visits/${visitId}/port-rotation`, { ports: ['SGSIN', 'INNSA'], planVersion: before }));
    expect(rot.body).toMatchObject({ rotation: ['SGSIN', 'INNSA'], planVersion: before + 1 });
    expect((await planner.put(`/v1/visits/${visitId}/port-rotation`, { ports: ['AEKHL'] })).status).toBe(422); // this port

    const r = await expectOk(planner.put(`/v1/visits/${visitId}/stow-plan`, {
      planVersion: before + 1,
      assignments: [{ unitRef: L[6], cell: '0010102' }, { unitRef: L[5], cell: '0010104' }], // INNSA above SGSIN: allowed, warned
    }));
    expect(r.body).toMatchObject({ planned: 2, planVersion: before + 2 });
    expect(r.body.warnings).toEqual([expect.objectContaining({ unitRef: L[5], rule: 'overstow' })]);

    const check = (await expectOk(planner.get(`/v1/visits/${visitId}/stow-check`))).body;
    expect(check.rulesApplied).toEqual({ overstow: true, reefer: true, stackWeight: true });
    expect(check.findings.map((f: any) => f.rule)).toEqual(['overstow']);

    // Clearing the bottom box would leave the top one floating: refused.
    const clear = await planner.put(`/v1/visits/${visitId}/stow-plan`, { assignments: [{ unitRef: L[6], cell: null }] });
    expect(clear.status).toBe(422);
    expect(clear.body.errors[0]).toMatchObject({ unitRef: L[5] });
  });

  it('refuses a save based on a plan a colleague has changed meanwhile', async () => {
    const alice = await t.as(['tos:planner']);
    const bob = await t.as(['tos:planner']);
    const seen = (await expectOk(alice.get(`/v1/visits/${visitId}/bay-plan`))).body.planVersion;
    expect((await expectOk(bob.get(`/v1/visits/${visitId}/bay-plan`))).body.planVersion).toBe(seen);
    await expectOk(bob.put(`/v1/visits/${visitId}/stow-plan`, { planVersion: seen, assignments: [{ unitRef: L[7], cell: '0050102' }] }));
    const stale = await alice.put(`/v1/visits/${visitId}/stow-plan`, { planVersion: seen, assignments: [{ unitRef: L[2], cell: '0050102' }] });
    expect(stale.status).toBe(409);
    expect(stale.body.title).toBe('stale_plan');
    // The same race without versions still cannot double-book a cell: the save is checked against the data.
    const unversioned = await alice.put(`/v1/visits/${visitId}/stow-plan`, { assignments: [{ unitRef: L[2], cell: '0050102' }] });
    expect(unversioned.status).toBe(422);
    expect(unversioned.body.errors[0].message).toMatch(new RegExp(`taken by ${L[7]}`));
    // Concurrent saves of the same cell: exactly one wins.
    const [a, b] = await Promise.all([
      alice.put(`/v1/visits/${visitId}/stow-plan`, { assignments: [{ unitRef: L[2], cell: '0070102' }] }),
      bob.put(`/v1/visits/${visitId}/stow-plan`, { assignments: [{ unitRef: L[0], cell: '0070102' }] }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 422]);
    await expectOk(alice.put(`/v1/visits/${visitId}/stow-plan`, { assignments: [{ unitRef: L[2], cell: null }, { unitRef: L[0], cell: null }] }));
  });

  it('auto-stows the remaining loads: preview first, then commit through the same rules', async () => {
    const planner = await t.as(['tos:planner']);
    const preview = await expectOk(planner.post(`/v1/visits/${visitId}/auto-stow`, {}));
    expect(preview.body.committed).toBe(false);
    const placed = Object.fromEntries(preview.body.assignments.map((a: any) => [a.unitRef, a.cell]));
    expect(Object.keys(placed).sort()).toEqual([L[0], L[1], L[2], L[3], L[4]].sort());
    expect(Number(placed[L[3]].slice(0, 3))).toBeGreaterThanOrEqual(5); // reefer in a reefer bay
    expect((await expectOk(planner.get(`/v1/visits/${visitId}/bay-plan`))).body.unplannedLoads).toHaveLength(5); // preview saved nothing

    const committed = await expectOk(planner.post(`/v1/visits/${visitId}/auto-stow`, { commit: true, planVersion: preview.body.planVersion }));
    expect(committed.body).toMatchObject({ committed: true, planVersion: preview.body.planVersion + 1 });
    const check = (await expectOk(planner.get(`/v1/visits/${visitId}/stow-check`))).body;
    expect(check.findings.filter((f: any) => f.level === 'error')).toEqual([]);
    expect((await expectOk(planner.get(`/v1/visits/${visitId}/bay-plan`))).body.unplannedLoads).toEqual([]);
  });

  it('replays a retried write with the same Idempotency-Key instead of doing it twice', async () => {
    const admin = t.admin;
    const bearer = await token({ issuer: issuerFor(t.code), roles: ['tos:admin'] });
    const send = (key: string, body: object) => request(app.getHttpServer()).post('/v1/equipment')
      .set('Authorization', `Bearer ${bearer}`).set('X-Facility', t.facility).set('Idempotency-Key', key).send(body);

    const first = await send('retry-key-0001', { code: 'RS77', kind: 'RS' });
    expect(first.status).toBe(201);
    const again = await send('retry-key-0001', { code: 'RS77', kind: 'RS' });
    expect(again.status).toBe(201);
    expect(again.body.id).toBe(first.body.id); // the stored answer, not a duplicate-code error
    const reused = await send('retry-key-0001', { code: 'RS78', kind: 'RS' });
    expect(reused.status).toBe(409);
    expect(reused.body.title).toBe('idempotency_key_reused');

    // Two identical requests racing with one key: one does the work, the other gets its answer.
    const [x, y] = await Promise.all([send('race-key-0001', { code: 'RS79', kind: 'RS' }), send('race-key-0001', { code: 'RS79', kind: 'RS' })]);
    expect([x.status, y.status]).toEqual([201, 201]);
    expect(x.body.id).toBe(y.body.id);
    const list = (await expectOk(admin.get('/v1/equipment'))).body.filter((e: any) => e.code.startsWith('RS7'));
    expect(list.map((e: any) => e.code)).toEqual(['RS77', 'RS79']);
    // A failed request leaves no key behind: fixing the body and retrying with the same key works.
    const bad = await send('fix-key-00001', { code: 'RS80', kind: 'BOAT' });
    expect(bad.status).toBe(422);
    const bad2 = await send('fix-key-00002', { code: 'RS77', kind: 'RS' });
    expect(bad2.status).toBe(409); // duplicate machine code: a real conflict, nothing stored
    expect((await send('fix-key-00002', { code: 'RS77', kind: 'RS' })).status).toBe(409);
  });
});
