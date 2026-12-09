import { Injectable } from '@nestjs/common';
import { RequestContext } from '../platform/context';
import { Tx } from '../platform/db/database.service';
import { ApiError } from '../platform/errors';
import { EventsService } from '../platform/events/events.service';
import { FacilityRow } from '../platform/facility';
import { BACKLOG_HOURS, CapDeployment, CapVisit, DEFAULT_RATE, hourly, KIND_GROUP, outlook } from './capacity';
import { EquipmentService } from './equipment.service';

const HOUR = 3_600_000;
const OUTLOOK_HOURS = 72;
const VESSEL_MOVES = ['DISCHARGE', 'LOAD', 'RESTOW'];
const YARD_BACKLOG = ['YARD_SHIFT', 'HOUSEKEEPING', 'GATE_IN', 'GATE_OUT'];
const RAIL_BACKLOG = ['RAIL_DISCHARGE', 'RAIL_LOAD'];

export interface PlanRow {
  id: string;
  shift: string;
  shiftName: string;
  workDate: string;
  startsAt: string;
  endsAt: string;
  status: 'DRAFT' | 'PUBLISHED' | 'CLOSED';
  version: number;
  notes: string | null;
  publishedAt: string | null;
  publishedBy: string | null;
}

export interface DeploymentInput {
  equipment: string;
  workQueue?: string | null;
  gang?: string | null;
  operator?: string | null;
  from?: string;
  to?: string;
  movesPerHour?: number | null;
  note?: string | null;
}

const PLAN_COLS = `p.id, s.code AS shift, s.name AS "shiftName", to_char(p.work_date, 'YYYY-MM-DD') AS "workDate",
  p.starts_at AS "startsAt", p.ends_at AS "endsAt", p.status, p.version, p.notes, p.published_at AS "publishedAt",
  p.published_by AS "publishedBy"`;

/** Effective moves per hour: the deployment's override, else the machine's, else the default for its kind. */
export const rateOf = (kind: string, machine: number | null, override: number | null) =>
  Number(override ?? machine ?? DEFAULT_RATE[kind] ?? 0);

/**
 * Shift plans and deployments. Every change locks the plan (optimistic version check), then the machine and gang rows
 * it touches, in that order, and refuses a deployment that overlaps the same machine or gang anywhere else.
 */
@Injectable()
export class DeploymentService {
  constructor(
    private readonly events: EventsService,
    private readonly equipment: EquipmentService,
  ) {}

  async createPlan(tx: Tx, ctx: RequestContext, f: FacilityRow, shiftCode: string, workDate: string, notes?: string) {
    const shift = await tx.must<{ id: string }>('SELECT id FROM shifts WHERE facility_id = $1 AND code = $2', [f.id, shiftCode], `Shift ${shiftCode}`);
    // Local shift times on the work date in the facility's zone; a shift that ends at or before it starts ends next day.
    const row = await tx.one<{ id: string }>(
      `INSERT INTO shift_plans (tenant_id, facility_id, shift_id, work_date, starts_at, ends_at, notes)
       SELECT current_tenant(), $1, s.id, $3::date,
              ($3::date + s.starts_at) AT TIME ZONE $4,
              ($3::date + s.ends_at + CASE WHEN s.ends_at <= s.starts_at THEN interval '1 day' ELSE interval '0' END) AT TIME ZONE $4,
              $5
         FROM shifts s WHERE s.id = $2
       ON CONFLICT (facility_id, shift_id, work_date) DO NOTHING RETURNING id`,
      [f.id, shift.id, workDate, f.timezone, notes ?? null],
    );
    if (!row) throw ApiError.conflict('plan_exists', `A plan for ${shiftCode} on ${workDate} already exists`);
    await this.events.emit(tx, ctx, {
      type: 'deployment.plan_created', aggregateType: 'shift_plan', aggregateId: row.id, facilityId: f.id,
      payload: { shift: shiftCode, workDate },
    });
    return this.plan(tx, f, row.id);
  }

  listPlans(tx: Tx, f: FacilityRow, from: string, to: string) {
    return tx.many<PlanRow & { deployments: number }>(
      `SELECT ${PLAN_COLS}, (SELECT count(*)::int FROM deployments d WHERE d.shift_plan_id = p.id) AS deployments
         FROM shift_plans p JOIN shifts s ON s.id = p.shift_id
        WHERE p.facility_id = $1 AND p.work_date BETWEEN $2::date AND $3::date
        ORDER BY p.starts_at`,
      [f.id, from, to],
    );
  }

  async plan(tx: Tx, f: FacilityRow, id: string) {
    const p = await tx.must<PlanRow>(
      `SELECT ${PLAN_COLS} FROM shift_plans p JOIN shifts s ON s.id = p.shift_id WHERE p.facility_id = $1 AND p.id = $2`,
      [f.id, id],
      'Shift plan',
    );
    const rows = await tx.many<{
      id: string; equipment: string; kind: string; equipmentStatus: string; machineRate: string | null; rate: string | null;
      workQueue: string | null; visitRef: string | null; gang: string | null; operator: string | null; from: string; to: string;
      note: string | null;
    }>(
      `SELECT d.id, e.code AS equipment, e.kind, e.status AS "equipmentStatus", e.moves_per_hour AS "machineRate",
              d.moves_per_hour AS rate, q.code AS "workQueue", v.visit_ref AS "visitRef", g.code AS gang, d.operator,
              d.from_at AS "from", d.to_at AS "to", d.note
         FROM deployments d
         JOIN equipment e ON e.id = d.equipment_id
         LEFT JOIN work_queues q ON q.id = d.work_queue_id
         LEFT JOIN vessel_visits v ON v.id = q.visit_id
         LEFT JOIN gangs g ON g.id = d.gang_id
        WHERE d.shift_plan_id = $1
        ORDER BY e.kind, e.code, d.from_at`,
      [id],
    );
    const deployments = rows.map(({ machineRate, rate, ...r }) => ({
      ...r,
      group: KIND_GROUP[r.kind] ?? null,
      movesPerHour: rate === null ? null : Number(rate),
      effectiveRate: rateOf(r.kind, machineRate === null ? null : Number(machineRate), rate === null ? null : Number(rate)),
      // OFFLINE only means nobody is logged on yet; a breakdown or maintenance takes the machine out of the plan's capacity.
      available: r.equipmentStatus !== 'BREAKDOWN' && r.equipmentStatus !== 'MAINTENANCE',
    }));
    return { ...p, deployments };
  }

  /** Lock the plan for a change; refuses a closed plan or a stale version. */
  private async lock(tx: Tx, f: FacilityRow, id: string, expected?: number) {
    const p = await tx.must<{ id: string; status: string; version: number; starts_at: Date; ends_at: Date }>(
      'SELECT id, status, version, starts_at, ends_at FROM shift_plans WHERE facility_id = $1 AND id = $2 FOR UPDATE',
      [f.id, id],
      'Shift plan',
    );
    if (p.status === 'CLOSED') throw ApiError.conflict('plan_closed', 'This shift plan is closed');
    if (expected !== undefined && expected !== p.version) {
      throw ApiError.conflict('stale_plan', `The shift plan changed since you loaded it (version ${expected}, now ${p.version}); refresh and try again`);
    }
    return p;
  }

  private async bump(tx: Tx, ctx: RequestContext, f: FacilityRow, id: string, what: string, payload: Record<string, unknown>) {
    await tx.exec('UPDATE shift_plans SET version = version + 1 WHERE id = $1', [id]);
    await this.events.emit(tx, ctx, {
      type: `deployment.${what}`, aggregateType: 'shift_plan', aggregateId: id, facilityId: f.id, payload,
    });
  }

  async addDeployment(tx: Tx, ctx: RequestContext, f: FacilityRow, planId: string, b: DeploymentInput, expected?: number, replaceId?: string) {
    const p = await this.lock(tx, f, planId, expected);
    if (replaceId) {
      const gone = await tx.one('DELETE FROM deployments WHERE id = $1 AND shift_plan_id = $2 RETURNING id', [replaceId, planId]);
      if (!gone) throw ApiError.notFound('Deployment');
    }
    await this.insert(tx, ctx, f, p, b);
    await this.bump(tx, ctx, f, planId, replaceId ? 'changed' : 'added', { equipment: b.equipment, workQueue: b.workQueue ?? null });
    return this.plan(tx, f, planId);
  }

  async removeDeployment(tx: Tx, ctx: RequestContext, f: FacilityRow, planId: string, depId: string, expected?: number) {
    await this.lock(tx, f, planId, expected);
    const gone = await tx.one<{ code: string }>(
      `DELETE FROM deployments d USING equipment e WHERE d.id = $1 AND d.shift_plan_id = $2 AND e.id = d.equipment_id RETURNING e.code`,
      [depId, planId],
    );
    if (!gone) throw ApiError.notFound('Deployment');
    await this.bump(tx, ctx, f, planId, 'removed', { equipment: gone.code });
    return this.plan(tx, f, planId);
  }

  /** Copy another plan's deployments, shifted by the difference in start times. All or nothing. */
  async copy(tx: Tx, ctx: RequestContext, f: FacilityRow, planId: string, fromPlanId: string, expected?: number) {
    const p = await this.lock(tx, f, planId, expected);
    if (fromPlanId === planId) throw ApiError.invalid('Pick another plan to copy from');
    const src = await this.plan(tx, f, fromPlanId);
    const shift = p.starts_at.getTime() - Date.parse(src.startsAt);
    // Lock machines in a fixed order so concurrent copies cannot deadlock.
    const sorted = [...src.deployments].sort((a, b) => a.equipment.localeCompare(b.equipment) || a.from.localeCompare(b.from));
    for (const d of sorted) {
      await this.insert(tx, ctx, f, p, {
        equipment: d.equipment, workQueue: d.workQueue, gang: d.gang, operator: d.operator, movesPerHour: d.movesPerHour, note: d.note,
        from: new Date(Date.parse(d.from) + shift).toISOString(), to: new Date(Date.parse(d.to) + shift).toISOString(),
      }, true);
    }
    await this.bump(tx, ctx, f, planId, 'copied', { from: fromPlanId, count: sorted.length });
    return this.plan(tx, f, planId);
  }

  async setStatus(tx: Tx, ctx: RequestContext, f: FacilityRow, planId: string, status: 'PUBLISHED' | 'CLOSED', expected?: number) {
    const p = await this.lock(tx, f, planId, expected);
    if (p.status === status) throw ApiError.conflict('no_change', `The plan is already ${status}`);
    await tx.exec(
      `UPDATE shift_plans SET status = $2, published_at = CASE WHEN $2 = 'PUBLISHED' THEN now() ELSE published_at END,
              published_by = CASE WHEN $2 = 'PUBLISHED' THEN $3 ELSE published_by END WHERE id = $1`,
      [planId, status, ctx.subject],
    );
    await this.bump(tx, ctx, f, planId, status === 'PUBLISHED' ? 'published' : 'closed', {});
    return this.plan(tx, f, planId);
  }

  private async insert(
    tx: Tx, ctx: RequestContext, f: FacilityRow, p: { id: string; starts_at: Date; ends_at: Date }, b: DeploymentInput, clip = false,
  ) {
    let from = b.from ? Date.parse(b.from) : p.starts_at.getTime();
    let to = b.to ? Date.parse(b.to) : p.ends_at.getTime();
    if (clip) { from = Math.max(from, p.starts_at.getTime()); to = Math.min(to, p.ends_at.getTime()); }
    if (!(to > from)) throw ApiError.invalid(`${b.equipment}: the deployment must end after it starts`);
    if (from < p.starts_at.getTime() || to > p.ends_at.getTime()) {
      throw ApiError.invalid(`${b.equipment}: the deployment must lie within the shift (${p.starts_at.toISOString()} to ${p.ends_at.toISOString()})`);
    }
    const eq = await this.equipment.byCode(tx, f.id, b.equipment, true);
    if (KIND_GROUP[eq.kind] === undefined) throw ApiError.invalid(`${eq.code}: unknown machine kind ${eq.kind}`);
    const queue = b.workQueue
      ? await tx.must<{ id: string; status: string }>('SELECT id, status FROM work_queues WHERE facility_id = $1 AND code = $2', [f.id, b.workQueue], `Work queue ${b.workQueue}`)
      : null;
    if (queue?.status === 'CLOSED') throw ApiError.conflict('queue_closed', `Work queue ${b.workQueue} is closed`);
    const gang = b.gang
      ? await tx.must<{ id: string }>('SELECT id FROM gangs WHERE facility_id = $1 AND code = $2 FOR UPDATE', [f.id, b.gang], `Gang ${b.gang}`)
      : null;
    const clash = await tx.one<{ where: string; from_at: Date; to_at: Date }>(
      `SELECT coalesce(q.code, 'general duty') || ' (' || s.code || ' ' || to_char(p.work_date, 'YYYY-MM-DD') || ')' AS where, d.from_at, d.to_at
         FROM deployments d JOIN shift_plans p ON p.id = d.shift_plan_id JOIN shifts s ON s.id = p.shift_id
         LEFT JOIN work_queues q ON q.id = d.work_queue_id
        WHERE d.equipment_id = $1 AND d.from_at < $3 AND d.to_at > $2 LIMIT 1`,
      [eq.id, new Date(from), new Date(to)],
    );
    if (clash) {
      throw ApiError.conflict('equipment_double_booked', `${eq.code} is already deployed on ${clash.where} from ${clash.from_at.toISOString()} to ${clash.to_at.toISOString()}`);
    }
    if (gang) {
      const g = await tx.one<{ where: string }>(
        `SELECT e.code AS where FROM deployments d JOIN equipment e ON e.id = d.equipment_id
          WHERE d.gang_id = $1 AND d.from_at < $3 AND d.to_at > $2 LIMIT 1`,
        [gang.id, new Date(from), new Date(to)],
      );
      if (g) throw ApiError.conflict('gang_double_booked', `Gang ${b.gang} is already deployed on ${g.where} at that time`);
    }
    await tx.exec(
      `INSERT INTO deployments (tenant_id, facility_id, shift_plan_id, equipment_id, work_queue_id, gang_id, operator, from_at, to_at,
                                moves_per_hour, note, created_by)
       VALUES (current_tenant(), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [f.id, p.id, eq.id, queue?.id ?? null, gang?.id ?? null, b.operator ?? null, new Date(from), new Date(to), b.movesPerHour ?? null, b.note ?? null, ctx.subject],
    );
  }

  /** Hourly capacity against demand from `from` (rounded down to the hour) for `hours` hours. */
  async capacity(tx: Tx, f: FacilityRow, fromIso: string | undefined, hours: number) {
    const now = Date.now();
    const from = Math.floor((fromIso ? Date.parse(fromIso) : now) / HOUR) * HOUR;
    const to = from + hours * HOUR;
    const depRows = await tx.many<{
      equipment: string; kind: string; status: string; machine_rate: string | null; rate: string | null; from_at: Date; to_at: Date;
      queue_id: string | null; queue: string | null; visit_from: Date | null; visit_to: Date | null; visit_ref: string | null; plan_status: string;
    }>(
      `SELECT e.code AS equipment, e.kind, e.status, e.moves_per_hour AS machine_rate, d.moves_per_hour AS rate, d.from_at, d.to_at,
              d.work_queue_id AS queue_id, q.code AS queue, coalesce(v.ata, v.etb, v.eta) AS visit_from, coalesce(v.atd, v.etd) AS visit_to,
              v.visit_ref, p.status AS plan_status
         FROM deployments d
         JOIN shift_plans p ON p.id = d.shift_plan_id
         JOIN equipment e ON e.id = d.equipment_id
         LEFT JOIN work_queues q ON q.id = d.work_queue_id
         LEFT JOIN vessel_visits v ON v.id = q.visit_id
        WHERE d.facility_id = $1 AND d.from_at < $3 AND d.to_at > $2`,
      // The outlook looks up to OUTLOOK_HOURS ahead of now, whatever window the grid shows.
      [f.id, new Date(Math.min(from, now)), new Date(Math.max(to, now + OUTLOOK_HOURS * HOUR))],
    );
    const deps = depRows.map((d) => ({
      equipment: d.equipment, kind: d.kind, from: d.from_at.getTime(), to: d.to_at.getTime(), queueId: d.queue_id,
      rate: rateOf(d.kind, d.machine_rate === null ? null : Number(d.machine_rate), d.rate === null ? null : Number(d.rate)),
      available: d.status !== 'BREAKDOWN' && d.status !== 'MAINTENANCE',
    })) satisfies (CapDeployment & { queueId: string | null })[];

    const visitRows = await tx.many<{ id: string; visit_ref: string; vessel: string | null; remaining: number; start: Date | null; end: Date | null; queue_ids: string[] }>(
      `SELECT v.id, v.visit_ref, vs.name AS vessel, coalesce(v.ata, v.etb, v.eta) AS start, coalesce(v.atd, v.etd) AS end,
              (SELECT count(*)::int FROM work_instructions w
                WHERE w.visit_id = v.id AND w.move_kind = ANY($2) AND w.status IN ('PLANNED','DISPATCHED','IN_PROGRESS')) AS remaining,
              coalesce((SELECT array_agg(q.id) FROM work_queues q WHERE q.visit_id = v.id AND q.status <> 'CLOSED'), '{}') AS queue_ids
         FROM vessel_visits v LEFT JOIN vessels vs ON vs.id = v.vessel_id
        WHERE v.facility_id = $1 AND v.phase NOT IN ('DEPARTED','CANCELLED')
          AND coalesce(v.ata, v.etb, v.eta, now()) < $3`,
      [f.id, VESSEL_MOVES, new Date(Math.max(to, now + OUTLOOK_HOURS * HOUR))],
    );
    const visits: CapVisit[] = visitRows.filter((v) => v.remaining > 0).map((v) => ({
      visitRef: v.visit_ref, vessel: v.vessel, remaining: v.remaining, start: v.start?.getTime() ?? null, end: v.end?.getTime() ?? null, queueIds: v.queue_ids,
    }));
    const back = await tx.one<{ yard: number; rail: number }>(
      `SELECT count(*) FILTER (WHERE move_kind = ANY($2))::int AS yard, count(*) FILTER (WHERE move_kind = ANY($3))::int AS rail
         FROM work_instructions WHERE facility_id = $1 AND status IN ('PLANNED','DISPATCHED','IN_PROGRESS') AND visit_id IS NULL`,
      [f.id, YARD_BACKLOG, RAIL_BACKLOG],
    );

    const warnings: { kind: string; message: string }[] = [];
    for (const d of depRows.filter((x) => x.from_at.getTime() < to && x.to_at.getTime() > from)) {
      if (d.status === 'BREAKDOWN' || d.status === 'MAINTENANCE') {
        warnings.push({ kind: 'machine_unavailable', message: `${d.equipment} is deployed${d.queue ? ` on ${d.queue}` : ''} but is in ${d.status.toLowerCase()}; its capacity is not counted` });
      }
      if (d.visit_ref && ((d.visit_to && d.from_at >= d.visit_to) || (d.visit_from && d.to_at <= d.visit_from))) {
        warnings.push({ kind: 'vessel_not_alongside', message: `${d.equipment} is deployed on ${d.queue} while ${d.visit_ref} is not expected alongside` });
      }
    }
    const rows = hourly(from, hours, now, deps, visits, back ?? { yard: 0, rail: 0 });
    return {
      from: new Date(from).toISOString(),
      hours,
      backlogHours: BACKLOG_HOURS,
      rows,
      vessels: outlook(now, OUTLOOK_HOURS, deps, visits),
      backlog: back ?? { yard: 0, rail: 0 },
      warnings: [...new Map(warnings.map((w) => [w.message, w])).values()],
    };
  }
}
