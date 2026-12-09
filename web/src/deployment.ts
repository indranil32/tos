import { CapacityCell, ShiftPlan } from './types';

/** How loaded an hour is: the key into the capacityLoad colour domain. */
export function loadOf(c: CapacityCell): 'OK' | 'TIGHT' | 'SHORT' | 'IDLE' | null {
  if (c.demand <= 0) return c.capacity > 0 ? 'IDLE' : null;
  if (c.capacity <= 0 || c.demand > c.capacity) return 'SHORT';
  return c.demand > 0.85 * c.capacity ? 'TIGHT' : 'OK';
}

/** Local clock and date helpers in the terminal's time zone (shifts are defined in local time). */
export function clock(tz: string) {
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const hm = (iso: string | number) => time.format(new Date(iso));
  const minutes = (iso: string) => { const [h, m] = hm(iso).split(':').map(Number); return h * 60 + m; };
  return {
    hm,
    today: () => dateFmt.format(new Date()),
    /** hh:mm, with the local month-day when it is not today. */
    when: (iso: string) => {
      const d = dateFmt.format(new Date(iso));
      return d === dateFmt.format(new Date()) ? hm(iso) : `${hm(iso)} (${d.slice(5)})`;
    },
    /** The shift on now and the local date it started on (a night shift after midnight belongs to yesterday). */
    current<S extends { code: string; startsAt: string; endsAt: string }>(shifts: S[], now = Date.now()): { code: string; date: string } | null {
      const toMin = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
      const nowMin = toMin(hm(now));
      for (const s of shifts) {
        const a = toMin(s.startsAt);
        const b = toMin(s.endsAt);
        if (a < b ? nowMin >= a && nowMin < b : nowMin >= a || nowMin < b) {
          const date = a > b && nowMin < b ? dateFmt.format(new Date(now - 86_400_000)) : dateFmt.format(new Date(now));
          return { code: s.code, date };
        }
      }
      return null;
    },
    /** The instant inside the plan whose local clock reads hh:mm (an end time equal to the start means the plan's end). */
    at(plan: ShiftPlan, value: string, isEnd: boolean) {
      const [h, m] = value.split(':').map(Number);
      const length = (Date.parse(plan.endsAt) - Date.parse(plan.startsAt)) / 60000;
      let delta = (h * 60 + m - minutes(plan.startsAt) + 1440) % 1440;
      if (isEnd && delta === 0) delta = length;
      return new Date(Date.parse(plan.startsAt) + delta * 60000).toISOString();
    },
  };
}

