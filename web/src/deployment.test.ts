import { describe, expect, it } from 'vitest';
import { clock, loadOf } from './deployment';
import { ShiftPlan } from './types';

describe('deployment helpers', () => {
  it('colours an hour by how much of the deployed capacity it needs', () => {
    expect(loadOf({ demand: 10, capacity: 25, machines: 1 })).toBe('OK');
    expect(loadOf({ demand: 23, capacity: 25, machines: 1 })).toBe('TIGHT');
    expect(loadOf({ demand: 30, capacity: 25, machines: 1 })).toBe('SHORT');
    expect(loadOf({ demand: 5, capacity: 0, machines: 0 })).toBe('SHORT');
    expect(loadOf({ demand: 0, capacity: 25, machines: 1 })).toBe('IDLE');
    expect(loadOf({ demand: 0, capacity: 0, machines: 0 })).toBeNull();
  });

  it('turns terminal-local times into instants inside a night shift', () => {
    const c = clock('Asia/Dubai');
    // Night shift 18:00–06:00 Dubai (UTC+4) on 10 Dec = 14:00Z on the 10th to 02:00Z on the 11th.
    const plan = { startsAt: '2026-12-10T14:00:00.000Z', endsAt: '2026-12-11T02:00:00.000Z' } as ShiftPlan;
    expect(c.hm(plan.startsAt)).toBe('18:00');
    expect(c.at(plan, '22:30', false)).toBe('2026-12-10T18:30:00.000Z');
    expect(c.at(plan, '02:00', false)).toBe('2026-12-10T22:00:00.000Z'); // after midnight: next day
    expect(c.at(plan, '18:00', true)).toBe('2026-12-11T02:00:00.000Z'); // an end at the start time is the end of the shift
  });

  it('finds the shift on now, dating a night shift after midnight to the day it started', () => {
    const c = clock('Asia/Dubai');
    const shifts = [{ code: 'DAY', startsAt: '07:00', endsAt: '19:00' }, { code: 'NIGHT', startsAt: '19:00', endsAt: '07:00' }];
    expect(c.current(shifts, Date.parse('2026-12-10T05:00:00Z'))).toEqual({ code: 'DAY', date: '2026-12-10' }); // 09:00
    expect(c.current(shifts, Date.parse('2026-12-10T16:00:00Z'))).toEqual({ code: 'NIGHT', date: '2026-12-10' }); // 20:00
    expect(c.current(shifts, Date.parse('2026-12-10T22:00:00Z'))).toEqual({ code: 'NIGHT', date: '2026-12-10' }); // 02:00 on the 11th
  });
});
