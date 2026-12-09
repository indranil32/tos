import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../api';
import { useSession } from '../App';
import { can } from '../auth';
import { useAction, useApi } from '../hooks';
import { useLive } from '../live';
import { TONES } from '../theme/colors';
import { AutoStowPreview, BayPlan, CraneSplitResult, Equipment, StowCheck } from '../types';
import { BayPlanView } from './BayPlan';
import { StatusBadge } from './Badges';

/** Bay plan with click-to-stow for load units. */
export function BayPlanPanel({ visitId }: { visitId: string }) {
  const plan = useApi<BayPlan>(`/v1/visits/${visitId}/bay-plan`);
  const check = useApi<StowCheck>(`/v1/visits/${visitId}/stow-check`);
  const { roles } = useSession();
  const [picking, setPicking] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<AutoStowPreview | null>(null);
  const [rotation, setRotation] = useState<string | null>(null);
  const { busy, error, run, setError } = useAction();
  const reload = () => { plan.reload(); check.reload(); };
  useLive(['unit.', 'work.', 'bayplan.', 'stowplan.', 'crane_split.'], reload, 600);
  const planner = can(roles, 'tos:planner');

  /** Every plan change carries the version on screen; if a colleague changed the plan meanwhile, refresh instead. */
  const save = (fn: (version: number) => Promise<{ warnings?: { unitRef: string; message: string }[] } | void>) => run(async () => {
    try {
      const r = await fn(plan.data!.planVersion);
      const w = r && 'warnings' in r ? r.warnings ?? [] : [];
      setNotice(w.length ? `Saved with ${w.length} warning(s): ${w.map((x) => `${x.unitRef} ${x.message}`).join('; ')}` : 'Saved.');
    } catch (e) {
      if ((e as ApiError).title === 'stale_plan') {
        setPreview(null);
        reload();
        throw new ApiError(409, 'stale_plan', 'A colleague changed this plan while you were looking at it. The latest plan is now on screen; please check it and try again.');
      }
      throw e;
    }
    setPicking(null);
    reload();
  });
  const stow = (unitRef: string, cell: string | null) => save((planVersion) => api.put(`/v1/visits/${visitId}/stow-plan`, { planVersion, assignments: [{ unitRef, cell }] }));

  if (!plan.data) return <p className="muted">{plan.error ?? 'Loading bay plan…'}</p>;
  const p = plan.data;
  const findings = check.data?.findings ?? [];
  return (
    <>
      {planner && (
        <div className="card form-row">
          <h3>Port rotation</h3>
          <input value={rotation ?? p.rotation.join(', ')} onChange={(e) => setRotation(e.target.value)} placeholder="Next ports in order, e.g. SGSIN, INNSA" style={{ minWidth: 280 }} />
          <button disabled={busy || rotation === null} onClick={() => save((planVersion) =>
            api.put(`/v1/visits/${visitId}/port-rotation`, { planVersion, ports: (rotation ?? '').split(/[\s,;]+/).filter(Boolean).map((x) => x.toUpperCase()) }).then(() => setRotation(null)))}>Save rotation</button>
          <span className="muted small">
            Checks on: {[check.data?.rulesApplied.overstow && 'overstow', check.data?.rulesApplied.reefer && 'reefer bays', check.data?.rulesApplied.stackWeight && 'stack weight', 'support'].filter(Boolean).join(', ')}.
            {!check.data?.rulesApplied.overstow && ' Add the rotation to check overstow.'}
          </span>
        </div>
      )}
      {planner && p.unplannedLoads.length > 0 && (
        <div className="card form-row">
          <h3>Loads without a cell ({p.unplannedLoads.length})</h3>
          <span className="muted">Pick a unit, then click an empty cell, or let the planner suggest cells.</span>
          <div className="flags wrap">
            {p.unplannedLoads.map((u) => (
              <button key={u.unitRef} className={picking === u.unitRef ? 'toggle active' : 'toggle'} onClick={() => setPicking(picking === u.unitRef ? null : u.unitRef)}
                title={`${u.isoType ?? ''} · POD ${u.pod ?? '?'}${u.weightKg ? ` · ${Math.round(u.weightKg / 100) / 10} t` : ''}`}>
                <span className="mono">{u.unitRef}</span> {u.isoType?.[0] === '2' ? '20′' : u.isoType ? '40′' : ''}
              </button>
            ))}
          </div>
          <button disabled={busy} onClick={() => run(async () => setPreview(await api.post<AutoStowPreview>(`/v1/visits/${visitId}/auto-stow`, {})))}>Suggest cells</button>
        </div>
      )}
      {preview && (
        <div className="card">
          <h3>Suggested cells</h3>
          {!preview.rotationKnown && <p className="muted">No port rotation: overstow is not considered.</p>}
          <table className="grid compact">
            <thead><tr><th>Unit</th><th>Cell</th><th>Warnings</th></tr></thead>
            <tbody>
              {preview.assignments.map((a) => <tr key={a.unitRef}><td className="mono">{a.unitRef}</td><td className="mono">{a.cell}</td><td>{a.warnings.join('; ')}</td></tr>)}
              {preview.unplaced.map((u) => <tr key={u.unitRef}><td className="mono">{u.unitRef}</td><td>–</td><td className="error">{u.reason}</td></tr>)}
            </tbody>
          </table>
          <div className="form-row">
            <button className="primary" disabled={busy || !preview.assignments.length} onClick={() => save(async () => {
              await api.post(`/v1/visits/${visitId}/auto-stow`, { commit: true, planVersion: preview.planVersion });
              setPreview(null);
            })}>Apply {preview.assignments.length} suggestion(s)</button>
            <button className="link" onClick={() => setPreview(null)}>Discard</button>
          </div>
        </div>
      )}
      {(error || notice) && <p className={error ? 'error' : 'ok'} onClick={() => { setError(null); setNotice(null); }}>{error ?? notice}</p>}
      {findings.length > 0 && (
        <details className="card">
          <summary>{findings.filter((x) => x.level === 'error').length} error(s), {findings.filter((x) => x.level === 'warning').length} warning(s) in the plan</summary>
          <ul className="findings">
            {findings.map((x, i) => <li key={i} className={x.level}><span className="mono">{x.cell}</span> {x.unitRef}: {x.message}</li>)}
          </ul>
        </details>
      )}
      {busy && <p className="muted">Saving…</p>}
      <BayPlanView plan={p} findings={findings} picking={picking} pickingIso={p.unplannedLoads.find((u) => u.unitRef === picking)?.isoType ?? null}
        onPickCell={planner ? (cell) => picking && stow(picking, cell) : undefined} />
    </>
  );
}

/** Crane split: choose cranes in quay order, run the split, see the resulting crane queues. */
export function CraneSplitPanel({ visitId }: { visitId: string }) {
  const { roles } = useSession();
  const cranes = useApi<Equipment[]>('/v1/equipment');
  const current = useApi<{ movesPerHour: number | null; queues: { queue: string; crane: string; craneStatus: string; status: string; bayFrom: number | null; bayTo: number | null; planned: number; active: number; completed: number }[] }>(`/v1/visits/${visitId}/crane-split`);
  const [chosen, setChosen] = useState<string[]>([]);
  const [rate, setRate] = useState('25');
  const [result, setResult] = useState<CraneSplitResult | null>(null);
  const { busy, error, run } = useAction();
  useLive(['work.', 'crane_split.', 'equipment.'], current.reload, 600);
  const quayCranes = (cranes.data ?? []).filter((e) => ['QC', 'MHC'].includes(e.kind));
  const toggle = (code: string) => setChosen(chosen.includes(code) ? chosen.filter((c) => c !== code) : [...chosen, code].sort((a, b) =>
    quayCranes.findIndex((q) => q.code === a) - quayCranes.findIndex((q) => q.code === b)));
  const live = (current.data?.queues ?? []).filter((q) => q.status !== 'CLOSED');
  return (
    <>
      {can(roles, 'tos:planner') && (
        <div className="card form-row">
          <h3>Split the work</h3>
          <span className="muted">Cranes in quay order (first crane takes the lowest bays):</span>
          {quayCranes.map((q) => (
            <label key={q.code} className="chip-check">
              <input type="checkbox" checked={chosen.includes(q.code)} onChange={() => toggle(q.code)} /> {q.code} <StatusBadge domain="equipmentStatus" value={q.status} />
            </label>
          ))}
          {!quayCranes.length && <span className="muted">No quay cranes recorded (Equipment page).</span>}
          <label>Moves/hour <input type="number" min={1} max={80} value={rate} onChange={(e) => setRate(e.target.value)} style={{ width: 70 }} /></label>
          <button className="primary" disabled={busy || !chosen.length} onClick={() => run(async () => {
            setResult(await api.post<CraneSplitResult>(`/v1/visits/${visitId}/crane-split`, { cranes: chosen, movesPerHour: Number(rate) }));
            current.reload();
          })}>Split</button>
          {error && <span className="error">{error}</span>}
        </div>
      )}
      {result && (
        <p className="ok">Split {result.totalMoves} moves at {result.movesPerHour}/h: the vessel needs about {result.vesselHours} h with {result.cranes.filter((c) => c.moves).length} crane(s).
          {result.withoutCell.length > 0 && <span className="error"> {result.withoutCell.length} load(s) have no cell yet and are not in any queue; stow them and split again.</span>}</p>
      )}
      <div className="card">
        <h3>Crane queues</h3>
        {live.length === 0 ? <p className="muted">No crane split yet.</p> : (
          <table className="grid compact">
            <thead><tr><th>Crane</th><th>Bays</th><th>Queue</th><th>Status</th><th>Planned</th><th>Working</th><th>Done</th><th>Progress</th><th>Hours left</th></tr></thead>
            <tbody>
              {live.map((q) => {
                const total = q.planned + q.active + q.completed;
                const pct = total ? Math.round((100 * q.completed) / total) : 0;
                return (
                  <tr key={q.queue}>
                    <td>{q.crane} <StatusBadge domain="equipmentStatus" value={q.craneStatus} /></td>
                    <td className="mono">{q.bayFrom !== null ? `${String(q.bayFrom).padStart(2, '0')}–${String(q.bayTo).padStart(2, '0')}` : '–'}</td>
                    <td><Link to={`/work/${encodeURIComponent(q.queue)}`}>{q.queue}</Link></td>
                    <td><StatusBadge domain="queueStatus" value={q.status} /></td>
                    <td className="num">{q.planned}</td>
                    <td className="num">{q.active}</td>
                    <td className="num">{q.completed}</td>
                    <td><span className="occ" title={`${pct}%`}><i style={{ width: `${pct}%`, background: TONES.active.solid }} /></span> {pct}%</td>
                    <td className="num">{current.data?.movesPerHour ? Math.round(((q.planned + q.active) / current.data.movesPerHour) * 10) / 10 : '–'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
