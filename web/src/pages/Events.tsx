import { useEffect, useState } from 'react';
import { api } from '../api';
import { DataGrid, GridColumn } from '../grid/DataGrid';
import { date, enumCol, num, text } from '../grid/columns';
import { useApi } from '../hooks';
import { useLive } from '../live';
import { DomainEventRow } from '../types';

const TYPES = ['vessel-call.updated', 'vessel.arrived', 'vessel.departed', 'loadlist.updated', 'unit.discharged', 'unit.loaded',
  'unit.gated-in', 'unit.gated-out', 'unit.vgm-set', 'hold.applied', 'hold.released', 'invoice.issued'];

const summary = (p: Record<string, unknown>) =>
  Object.entries(p).filter(([, v]) => v !== null && typeof v !== 'object').slice(0, 5).map(([k, v]) => `${k}: ${v}`).join(' · ');

const columns: GridColumn<DomainEventRow>[] = [
  num('id', '#', (r) => r.id),
  date('at', 'Time', (r) => r.occurred_at),
  enumCol('type', 'Event', (r) => r.type, TYPES),
  enumCol('aggregate', 'About', (r) => r.aggregate_type, ['unit', 'vessel_visit', 'invoice']),
  text('payload', 'Details', (r) => summary(r.payload)),
  text('actor', 'By', (r) => r.actor),
  text('facility', 'Terminal', (r) => r.facility, { hiddenByDefault: true }),
];

type Page = { events: DomainEventRow[]; nextBefore?: number };

/** Newest events first, 500 at a time; older pages load by key (fast at any depth of history). */
export function Events() {
  const { data, loading, error, reload } = useApi<Page>('/v1/events?newest=true');
  const [older, setOlder] = useState<DomainEventRow[]>([]);
  const [next, setNext] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  useEffect(() => { setOlder([]); setNext(data?.nextBefore); }, [data]);
  useLive([''], reload, 2000);
  const more = async () => {
    if (!next) return;
    setBusy(true);
    try {
      const p = await api.get<Page>(`/v1/events?before=${next}`);
      setOlder((o) => [...o, ...p.events]);
      setNext(p.nextBefore);
    } finally {
      setBusy(false);
    }
  };
  const rows = data ? [...data.events, ...older] : undefined;
  return (
    <>
      <h1>Events</h1>
      <p className="muted">Every change in the terminal, newest first. API and webhook consumers read the same feed.</p>
      <DataGrid id="events" rows={rows} loading={loading} error={error} columns={columns} rowKey={(r) => String(r.id)}
        quickFilters={['type']} defaultSort={[{ columnId: 'id', dir: 'desc' }]}
        actions={next ? <button disabled={busy} onClick={more}>{busy ? 'Loading…' : 'Load older events'}</button> : undefined} />
    </>
  );
}
