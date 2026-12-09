/**
 * Hourly capacity against demand for a window of hours (pure, no database).
 *
 * Capacity: each deployment contributes its machine's moves per hour, pro rata for the part of the hour it covers.
 * Demand:
 *  - a vessel call's open moves are spread evenly over its remaining working window (from now, or berthing if later,
 *    to ETD); a call already past its ETD puts all of them in the first hour;
 *  - every quay move needs a yard lift and a horizontal trip (truck or straddle);
 *  - open yard, gate and rail moves with no time of their own (backlog) are spread over the first BACKLOG_HOURS.
 * These are planning estimates: twin lifts, dual cycling and travel distance are not modelled.
 */

export const GROUPS = ['QUAY', 'YARD', 'HORIZONTAL', 'RAIL'] as const;
export type Group = (typeof GROUPS)[number];

/** Which capacity group a machine kind serves. Straddle carriers count as horizontal transport. */
export const KIND_GROUP: Record<string, Group | null> = {
  QC: 'QUAY', MHC: 'QUAY',
  RTG: 'YARD', RMG: 'YARD', RS: 'YARD', ECH: 'YARD', FLT: 'YARD',
  TT: 'HORIZONTAL', SC: 'HORIZONTAL', MAFI: 'HORIZONTAL',
  RAIL_CRANE: 'RAIL',
  PUMP: null,
};

/** Default sustained moves per hour by kind, when neither the machine nor the deployment says otherwise. */
export const DEFAULT_RATE: Record<string, number> = {
  QC: 25, MHC: 18, RTG: 20, RMG: 22, RS: 14, ECH: 16, FLT: 10, TT: 5, SC: 12, MAFI: 6, RAIL_CRANE: 20, PUMP: 0,
};

export const BACKLOG_HOURS = 4;
const HOUR = 3_600_000;

export interface CapDeployment {
  equipment: string;
  kind: string;
  from: number; // epoch ms
  to: number;
  rate: number;
  available: boolean; // false when the machine is broken down or in maintenance now
}

export interface CapVisit {
  visitRef: string;
  vessel: string | null;
  remaining: number; // open vessel moves
  start: number | null; // earliest work start (ata, etb or eta)
  end: number | null; // etd
  queueIds: string[];
}

export interface CapBacklog {
  yard: number; // housekeeping, yard shifts, gate moves
  rail: number; // rail discharge / load
}

export interface HourCell {
  demand: number;
  capacity: number;
  machines: number; // machine-hours deployed in this hour
}

export interface HourRow {
  hour: string; // ISO start of the hour
  cells: Record<Group, HourCell>;
}

const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
const round = (n: number) => Math.round(n * 10) / 10;

/** Window over which a call's remaining moves are worked, clipped to start no earlier than now. */
export function workWindow(v: CapVisit, now: number): { from: number; to: number } {
  const from = Math.max(v.start ?? now, now);
  const to = v.end ?? from + 24 * HOUR;
  return to > from ? { from, to } : { from: now, to: now + HOUR }; // overdue: all of it now
}

export function hourly(from: number, hours: number, now: number, deps: CapDeployment[], visits: CapVisit[], backlog: CapBacklog): HourRow[] {
  const rows: HourRow[] = [];
  for (let h = 0; h < hours; h++) {
    const h0 = from + h * HOUR;
    const h1 = h0 + HOUR;
    const cells = Object.fromEntries(GROUPS.map((g) => [g, { demand: 0, capacity: 0, machines: 0 }])) as Record<Group, HourCell>;
    for (const d of deps) {
      const g = KIND_GROUP[d.kind];
      if (!g || !d.available) continue;
      const share = overlap(d.from, d.to, h0, h1) / HOUR;
      if (!share) continue;
      cells[g].capacity += d.rate * share;
      cells[g].machines += share;
    }
    for (const v of visits) {
      if (v.remaining <= 0) continue;
      const w = workWindow(v, now);
      const part = (v.remaining * overlap(w.from, w.to, h0, h1)) / (w.to - w.from);
      cells.QUAY.demand += part;
      cells.YARD.demand += part;
      cells.HORIZONTAL.demand += part;
    }
    const b0 = Math.max(now, from);
    const bShare = overlap(b0, b0 + BACKLOG_HOURS * HOUR, h0, h1) / (BACKLOG_HOURS * HOUR);
    cells.YARD.demand += backlog.yard * bShare;
    cells.RAIL.demand += backlog.rail * bShare;
    cells.YARD.demand += backlog.rail * bShare; // a rail move also needs a yard lift
    for (const g of GROUPS) {
      cells[g].demand = round(cells[g].demand);
      cells[g].capacity = round(cells[g].capacity);
      cells[g].machines = round(cells[g].machines);
    }
    rows.push({ hour: new Date(h0).toISOString(), cells });
  }
  return rows;
}

export interface VesselOutlook {
  visitRef: string;
  vessel: string | null;
  remaining: number;
  etd: string | null;
  deployedRate: number; // quay moves per hour on its queues now, or of the next cranes due
  projectedFinish: string | null; // null when no crane is deployed
  late: boolean;
}

/**
 * When each call would finish with the quay cranes deployed on its queues, worked hour by hour from now
 * (a crane deployed only for part of the window contributes only then). Unfinished after the horizon = no projection.
 */
export function outlook(now: number, horizonHours: number, deps: (CapDeployment & { queueId: string | null })[], visits: CapVisit[]): VesselOutlook[] {
  return visits.map((v) => {
    const mine = deps.filter((d) => d.available && d.queueId && v.queueIds.includes(d.queueId) && KIND_GROUP[d.kind] === 'QUAY');
    // Cranes on the call now; if none, the next ones due on it.
    const onNow = mine.filter((d) => d.from <= now && d.to > now);
    const nextStart = Math.min(...mine.filter((d) => d.from > now).map((d) => d.from));
    const deployedRate = (onNow.length ? onNow : mine.filter((d) => d.from === nextStart)).reduce((s, d) => s + d.rate, 0);
    let left = v.remaining;
    let finish: number | null = left <= 0 ? now : null;
    const start = Math.max(now, v.start ?? now);
    for (let t = start; finish === null && t < now + horizonHours * HOUR; t += HOUR / 4) {
      const rate = mine.reduce((s, d) => s + (d.from <= t && t < d.to ? d.rate : 0), 0);
      left -= rate / 4;
      if (left <= 0) finish = t + HOUR / 4;
    }
    return {
      visitRef: v.visitRef,
      vessel: v.vessel,
      remaining: v.remaining,
      etd: v.end ? new Date(v.end).toISOString() : null,
      deployedRate: round(deployedRate),
      projectedFinish: finish === null ? null : new Date(finish).toISOString(),
      late: v.remaining > 0 && (finish === null || (v.end !== null && finish > v.end)),
    };
  });
}
