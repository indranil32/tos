import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { useSession } from '../App';
import { can } from '../auth';
import { StatusBadge, StatusLegend } from '../components/Badges';
import { useAction, useApi } from '../hooks';
import { useLive } from '../live';
import { statusOf } from '../theme/colors';
import { clock, loadOf } from '../deployment';
import { Capacity, CapacityGroup, Deployment, Equipment, Gang, Shift, ShiftPlan, WorkQueue } from '../types';

const GROUP_LABEL: Record<CapacityGroup, string> = {
  QUAY: 'Quay (cranes)', YARD: 'Yard (stacking)', HORIZONTAL: 'Horizontal (trucks, straddles)', RAIL: 'Rail',
};
const GROUPS: CapacityGroup[] = ['QUAY', 'YARD', 'HORIZONTAL', 'RAIL'];

export function DeploymentPage() {
  const { roles, facilities, facility } = useSession();
  const tz = facilities.find((f) => f.code === facility)?.timezone ?? 'UTC';
  const c = useMemo(() => clock(tz), [tz]);
  const [date, setDate] = useState(c.today());
  const [shiftCode, setShiftCode] = useState<string | null>(null);
  const shifts = useApi<Shift[]>('/v1/shifts');
  const plans = useApi<(ShiftPlan & { deployments: number })[]>(`/v1/shift-plans?from=${date}&to=${date}`);
  // Open on the shift that is on now.
  useEffect(() => {
    if (!shifts.data || shiftCode) return;
    const cur = c.current(shifts.data);
    if (cur) { setShiftCode(cur.code); setDate(cur.date); }
  }, [shifts.data, shiftCode, c]);
  const shift = shiftCode ?? shifts.data?.[0]?.code ?? null;
  const planSummary = plans.data?.find((p) => p.shift === shift);
  const plan = useApi<ShiftPlan>(planSummary ? `/v1/shift-plans/${planSummary.id}` : null);
  const planner = can(roles, 'tos:planner');
  const { busy, error, run } = useAction();
  useLive(['deployment.'], () => { plans.reload(); plan.reload(); });

  const create = () => run(async () => {
    const created = await api.post<ShiftPlan>('/v1/shift-plans', { shift, date });
    // Start from the most recent earlier plan of the same shift, if there is one in the last week.
    const from = new Date(Date.parse(date) - 7 * 86_400_000).toISOString().slice(0, 10);
    const earlier = (await api.get<ShiftPlan[]>(`/v1/shift-plans?from=${from}&to=${date}`))
      .filter((p) => p.shift === shift && p.id !== created.id && p.workDate < date).pop();
    if (earlier) await api.post(`/v1/shift-plans/${created.id}/copy`, { fromPlanId: earlier.id, planVersion: created.version });
    plans.reload();
  });

  return (
    <>
      <h1>Deployment</h1>
      <p className="muted">
        Which machines, gangs and operators work where in each shift, and whether that covers the work ahead hour by hour.
        Times are terminal time ({tz}). Machines on a published plan take jobs from their point of work first.
      </p>
      <div className="toolbar">
        <label>Date <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} /></label>
        {(shifts.data ?? []).map((s) => (
          <button key={s.code} className={s.code === shift ? 'primary' : ''} onClick={() => setShiftCode(s.code)}>
            {s.name} <span className="muted">{s.startsAt}–{s.endsAt}</span>
          </button>
        ))}
        {shifts.data?.length === 0 && <span className="muted">No shifts are defined for this terminal yet.</span>}
      </div>
      {error && <p className="error">{error}</p>}
      {shift && plans.data && !planSummary && (
        <div className="card">
          No plan for {shift} on {date}.{' '}
          {planner && <button className="primary" disabled={busy} onClick={create}>Create plan</button>}
          {planner && <span className="muted"> Starts from the last plan of this shift, if any.</span>}
        </div>
      )}
      {plan.data && <PlanView key={plan.data.id} plan={plan.data} c={c} planner={planner} reload={() => { plan.reload(); plans.reload(); }} />}
    </>
  );
}

function PlanView({ plan, c, planner, reload }: { plan: ShiftPlan; c: ReturnType<typeof clock>; planner: boolean; reload: () => void }) {
  const hours = Math.min(72, Math.ceil((Date.parse(plan.endsAt) - Date.parse(plan.startsAt)) / 3_600_000));
  const cap = useApi<Capacity>(`/v1/capacity?from=${encodeURIComponent(plan.startsAt)}&hours=${hours}`, [plan.version]);
  const { busy, error, run } = useAction();
  useLive(['work.', 'equipment.', 'vessel.', 'visit.'], cap.reload, 2000);
  const deps = plan.deployments ?? [];
  const closed = plan.status === 'CLOSED';
  const act = (fn: () => Promise<unknown>) => run(async () => { await fn(); reload(); });

  return (
    <>
      <div className="card">
        <div className="form-row">
          <h3>{plan.shiftName} · {plan.workDate}</h3>
          <StatusBadge domain="shiftPlanStatus" value={plan.status} />
          <span className="muted">{c.hm(plan.startsAt)}–{c.hm(plan.endsAt)} · {deps.length} deployment(s) · version {plan.version}</span>
          <span style={{ flex: 1 }} />
          {planner && plan.status === 'DRAFT' && (
            <button className="primary" disabled={busy} onClick={() => act(() => api.post(`/v1/shift-plans/${plan.id}/publish`, { planVersion: plan.version }))}>Publish</button>
          )}
          {planner && plan.status === 'PUBLISHED' && (
            <button disabled={busy} onClick={() => act(() => api.post(`/v1/shift-plans/${plan.id}/close`, { planVersion: plan.version }))}>Close shift</button>
          )}
        </div>
        {error && <p className="error">{error}</p>}
      </div>

      <div className="card">
        <h3>Hourly capacity</h3>
        <p className="muted">
          Moves per hour needed against moves per hour deployed. A vessel's open moves are spread over the time left before its ETD;
          each needs a crane, a yard lift and a truck trip. Open yard, gate and rail moves are spread over the next {cap.data?.backlogHours ?? 4} hours.
        </p>
        {cap.error && <p className="error">{cap.error}</p>}
        {cap.data && <CapacityGrid cap={cap.data} c={c} />}
        <StatusLegend domain="capacityLoad" />
        {cap.data?.warnings.map((w) => <p key={w.message} className="warn-line">⚠ {w.message}</p>)}
      </div>

      {cap.data && cap.data.vessels.length > 0 && (
        <div className="card">
          <h3>Vessel outlook</h3>
          <table className="grid compact">
            <thead><tr><th>Visit</th><th>Vessel</th><th>Moves left</th><th>Cranes deployed (moves/h)</th><th>Projected finish</th><th>ETD</th><th /></tr></thead>
            <tbody>
              {cap.data.vessels.map((v) => (
                <tr key={v.visitRef}>
                  <td className="mono">{v.visitRef}</td><td>{v.vessel}</td><td>{v.remaining}</td><td>{v.deployedRate || '–'}</td>
                  <td>{v.projectedFinish ? c.when(v.projectedFinish) : 'no crane deployed'}</td>
                  <td>{v.etd ? c.when(v.etd) : '–'}</td>
                  <td><StatusBadge domain="capacityLoad" value={v.late ? 'SHORT' : 'OK'} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card">
        <h3>Deployments</h3>
        {planner && !closed && <AddDeployment plan={plan} c={c} onDone={reload} />}
        {deps.length === 0 ? <p className="muted">Nothing deployed yet.</p> : (
          <table className="grid compact">
            <thead><tr><th>Machine</th><th>Kind</th><th>Point of work</th><th>Gang</th><th>Operator</th><th>From–to</th><th>Moves/h</th><th /></tr></thead>
            <tbody>
              {deps.map((d) => <DeploymentRow key={d.id} d={d} plan={plan} c={c} canEdit={planner && !closed} onDone={reload} />)}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

function CapacityGrid({ cap, c }: { cap: Capacity; c: ReturnType<typeof clock> }) {
  const groups = GROUPS.filter((g) => g !== 'RAIL' || cap.rows.some((r) => r.cells.RAIL.demand || r.cells.RAIL.capacity));
  return (
    <div className="cap-scroll">
      <table className="cap-grid">
        <thead><tr><th /> {cap.rows.map((r) => <th key={r.hour}>{c.hm(r.hour)}</th>)}</tr></thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g}>
              <th>{GROUP_LABEL[g]}</th>
              {cap.rows.map((r) => {
                const cell = r.cells[g];
                const load = loadOf(cell);
                const tone = load ? statusOf('capacityLoad', load)?.tone : null;
                return (
                  <td key={r.hour} style={tone ? { background: tone.bg, color: tone.fg, borderColor: tone.border } : undefined}
                    title={`${GROUP_LABEL[g]} ${c.hm(r.hour)}: needs ${cell.demand} moves, ${cell.capacity} deployed (${cell.machines} machine-hours)`}>
                    <div className="cap-need">{cell.demand ? (cell.demand < 1 ? cell.demand.toFixed(1) : Math.round(cell.demand)) : '·'}</div>
                    <div className="cap-have">{cell.capacity ? Math.round(cell.capacity) : '–'}</div>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">Top: moves needed. Bottom: moves deployed.</p>
    </div>
  );
}

function DeploymentRow({ d, plan, c, canEdit, onDone }: { d: Deployment; plan: ShiftPlan; c: ReturnType<typeof clock>; canEdit: boolean; onDone: () => void }) {
  const { busy, error, run } = useAction();
  const machine = statusOf('equipmentStatus', d.equipmentStatus);
  return (
    <tr style={{ boxShadow: d.available ? undefined : `inset 4px 0 ${machine?.tone.solid}` }}>
      <td className="mono">{d.equipment} {!d.available && <StatusBadge domain="equipmentStatus" value={d.equipmentStatus} />}</td>
      <td>{d.kind}</td>
      <td>{d.workQueue ? <><span className="mono">{d.workQueue}</span>{d.visitRef && <span className="muted"> · {d.visitRef}</span>}</> : <span className="muted">general duty</span>}</td>
      <td>{d.gang ?? '–'}</td>
      <td>{d.operator ?? '–'}</td>
      <td>{c.hm(d.from)}–{c.hm(d.to)}</td>
      <td>{d.effectiveRate}{d.movesPerHour === null && <span className="muted"> (default)</span>}</td>
      <td>
        {canEdit && <button className="link" disabled={busy} onClick={() => run(async () => {
          await api.del(`/v1/shift-plans/${plan.id}/deployments/${d.id}?planVersion=${plan.version}`);
          onDone();
        })}>Remove</button>}
        {error && <span className="error"> {error}</span>}
      </td>
    </tr>
  );
}

function AddDeployment({ plan, c, onDone }: { plan: ShiftPlan; c: ReturnType<typeof clock>; onDone: () => void }) {
  const machines = useApi<Equipment[]>('/v1/equipment');
  const queues = useApi<WorkQueue[]>('/v1/work-queues');
  const gangs = useApi<Gang[]>('/v1/gangs');
  const [equipment, setEquipment] = useState('');
  const [queue, setQueue] = useState('');
  const [gang, setGang] = useState('');
  const [operator, setOperator] = useState('');
  const [from, setFrom] = useState(c.hm(plan.startsAt));
  const [to, setTo] = useState(c.hm(plan.endsAt));
  const [rate, setRate] = useState('');
  const { busy, error, run } = useAction();
  const save = () => run(async () => {
    await api.post(`/v1/shift-plans/${plan.id}/deployments`, {
      equipment, workQueue: queue || null, gang: gang || null, operator: operator.trim() || null,
      from: c.at(plan, from, false), to: c.at(plan, to, true), movesPerHour: rate ? Number(rate) : null, planVersion: plan.version,
    });
    setEquipment(''); setQueue(''); setGang(''); setOperator(''); setRate('');
    onDone();
  });
  return (
    <div className="form-row" style={{ marginBottom: 10 }}>
      <select aria-label="Machine" value={equipment} onChange={(e) => setEquipment(e.target.value)}>
        <option value="">Machine…</option>
        {(machines.data ?? []).map((m) => <option key={m.code} value={m.code}>{m.code} · {m.kind}</option>)}
      </select>
      <select aria-label="Point of work" value={queue} onChange={(e) => setQueue(e.target.value)}>
        <option value="">General duty</option>
        {(queues.data ?? []).filter((q) => q.status !== 'CLOSED').map((q) => <option key={q.code} value={q.code}>{q.code}{q.visitRef ? ` · ${q.visitRef}` : ''}</option>)}
      </select>
      <select aria-label="Gang" value={gang} onChange={(e) => setGang(e.target.value)}>
        <option value="">No gang</option>
        {(gangs.data ?? []).map((g) => <option key={g.code} value={g.code}>{g.code} · {g.name}</option>)}
      </select>
      <input aria-label="Operator" placeholder="Operator" value={operator} onChange={(e) => setOperator(e.target.value)} style={{ width: 120 }} />
      <input aria-label="From" type="time" value={from} onChange={(e) => setFrom(e.target.value)} />
      <input aria-label="To" type="time" value={to} onChange={(e) => setTo(e.target.value)} />
      <input aria-label="Moves per hour" placeholder="Moves/h" type="number" min={1} value={rate} onChange={(e) => setRate(e.target.value)} style={{ width: 80 }} />
      <button className="primary" disabled={busy || !equipment} onClick={save}>Deploy</button>
      {error && <span className="error">{error}</span>}
    </div>
  );
}
