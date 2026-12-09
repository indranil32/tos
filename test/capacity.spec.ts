import { hourly, outlook } from '../src/equipment/capacity';

const H = 3_600_000;
const t0 = Date.UTC(2026, 11, 10, 6, 0);

describe('Hourly capacity', () => {
  const qc = (from: number, to: number, available = true) => ({ equipment: 'QC1', kind: 'QC', from, to, rate: 25, available, queueId: 'q1' });
  const visit = { visitRef: 'V1', vessel: 'STAR', remaining: 100, start: t0, end: t0 + 4 * H, queueIds: ['q1'] };

  it('spreads a call over its window and counts deployments pro rata', () => {
    const rows = hourly(t0, 6, t0, [qc(t0, t0 + 2.5 * H), { equipment: 'TT1', kind: 'TT', from: t0, to: t0 + 6 * H, rate: 5, available: true }], [visit], { yard: 8, rail: 0 });
    expect(rows.map((r) => r.cells.QUAY.demand)).toEqual([25, 25, 25, 25, 0, 0]);
    expect(rows.map((r) => r.cells.QUAY.capacity)).toEqual([25, 25, 12.5, 0, 0, 0]);
    expect(rows[0].cells.YARD.demand).toBe(27); // 25 for the vessel + 8 backlog over 4 hours
    expect(rows[0].cells.HORIZONTAL).toEqual({ demand: 25, capacity: 5, machines: 1 });
  });

  it('ignores broken-down machines and puts an overdue call in the first hour', () => {
    const rows = hourly(t0, 2, t0 + 5 * H, [qc(t0, t0 + 2 * H, false)], [visit], { yard: 0, rail: 0 });
    expect(rows[0].cells.QUAY.capacity).toBe(0);
    expect(rows.reduce((s, r) => s + r.cells.QUAY.demand, 0)).toBe(0); // now is past both hours
    const late = hourly(t0 + 5 * H, 2, t0 + 5 * H, [], [visit], { yard: 0, rail: 0 });
    expect(late[0].cells.QUAY.demand).toBe(100);
  });

  it('projects when each call finishes with the cranes deployed on its queues', () => {
    const [ok] = outlook(t0, 24, [qc(t0, t0 + 12 * H), { ...qc(t0, t0 + 12 * H), equipment: 'QC2' }], [visit]);
    expect(ok).toMatchObject({ deployedRate: 50, projectedFinish: new Date(t0 + 2 * H).toISOString(), late: false });
    const [slow] = outlook(t0, 24, [qc(t0, t0 + 12 * H)], [visit]);
    expect(slow.late).toBe(false); // 100 moves at 25/h = 4 h, exactly the window
    const [none] = outlook(t0, 24, [qc(t0, t0 + 12 * H, false)], [visit]);
    expect(none).toMatchObject({ projectedFinish: null, late: true });
  });
});
