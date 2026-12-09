import { autoStow, checkPlan, Occupant, VesselRules } from '../src/vessel/stow-rules';
import { parseCell } from '../src/vessel/stowage';

const rules = (over: Partial<VesselRules> = {}): VesselRules => ({
  maxBay: 7, maxRow: 2, holdTiers: 2, deckTiers: 2, reeferBays: null, maxStackKgDeck: null, maxStackKgHold: null, rotation: [], ...over,
});
const occ = (cell: string, unitRef: string, over: Partial<Occupant> = {}): Occupant => {
  const c = parseCell(cell)!;
  return { cell: c, unitRef, size: c.bay % 2 ? '20' : '40', weightKg: 15000, pod: 'SGSIN', isReefer: false, kind: 'LOAD', ...over };
};
const rulesOf = (f: { rule: string; level: string; unitRef: string }[]) => f.map((x) => `${x.unitRef}:${x.level}:${x.rule}`).sort();

describe('stow rules', () => {
  it('needs support: no floating units, 40 on two 20s, never 20 on 40', () => {
    const plan = [
      occ('0010204', 'FLOAT'),                    // hold tier 04 with nothing at 02
      occ('0030202', 'A20'), occ('0020204', 'F40'), // 40 over one 20 only (bay 01 empty)
      occ('0060202', 'B40'), occ('0050204', 'T20'), // 20 on a 40
      occ('0050282', 'DECK'),                     // deck bottom: stands on the hatch cover
    ];
    expect(rulesOf(checkPlan(plan, rules()).filter((x) => x.level === 'error'))).toEqual(['F40:error:support', 'FLOAT:error:support', 'T20:error:support']);
    // With both 20s under it the 40 stands.
    const ok = [occ('0010202', 'L'), occ('0030202', 'R'), occ('0020204', 'TOP')];
    expect(checkPlan(ok, rules()).filter((x) => x.level === 'error')).toEqual([]);
  });

  it('puts reefers only in reefer bays, once those are recorded', () => {
    const plan = [occ('0010282', 'R1', { isReefer: true }), occ('0050282', 'R2', { isReefer: true })];
    expect(rulesOf(checkPlan(plan, rules({ reeferBays: [5] })))).toEqual(['R1:error:reefer']);
    expect(checkPlan(plan, rules())).toEqual([]);
  });

  it('limits 20-foot stack weight, counting a 40 half on each side', () => {
    const plan = [occ('0010202', 'A', { weightKg: 20000 }), occ('0030202', 'B', { weightKg: 10000 }), occ('0020204', 'C', { weightKg: 24000 })];
    // Bay 01 stack: 20 + 12 = 32 t; bay 03: 10 + 12 = 22 t.
    expect(rulesOf(checkPlan(plan, rules({ maxStackKgHold: 30000 })))).toEqual(['C:error:weight', 'C:warning:heavy_on_light']);
    expect(checkPlan(plan, rules({ maxStackKgHold: 32000 })).filter((x) => x.rule === 'weight')).toEqual([]);
  });

  it('warns about overstow, hatch-cover overstow and heavy on light', () => {
    const r = rules({ rotation: ['SGSIN', 'INNSA'] });
    const plan = [
      occ('0010202', 'SIN', { pod: 'SGSIN', weightKg: 8000 }),
      occ('0010204', 'NSA', { pod: 'INNSA', weightKg: 20000 }), // later port above an earlier one, and 12 t heavier
      occ('0030282', 'DECK', { pod: 'INNSA' }),                 // deck over SGSIN hold cargo in the same hatch
    ];
    expect(rulesOf(checkPlan(plan, r))).toEqual(['DECK:warning:hatch_cover', 'NSA:warning:heavy_on_light', 'NSA:warning:overstow']);
    expect(checkPlan(plan, rules()).filter((x) => x.rule === 'overstow')).toEqual([]); // no rotation, no overstow check
  });

  it('auto-stows later ports low, keeps ports together and follows every rule', () => {
    const r = rules({ rotation: ['SGSIN', 'INNSA'], reeferBays: [7], maxBay: 7, maxRow: 1, holdTiers: 2, deckTiers: 1 });
    const loads = [
      { unitRef: 'S1', isoType: '22G1', weightKg: 10000, pod: 'SGSIN', isReefer: false },
      { unitRef: 'N1', isoType: '22G1', weightKg: 10000, pod: 'INNSA', isReefer: false },
      { unitRef: 'N2', isoType: '22G1', weightKg: 22000, pod: 'INNSA', isReefer: false },
      { unitRef: 'RF', isoType: '22R1', weightKg: 9000, pod: 'SGSIN', isReefer: true },
      { unitRef: 'X', isoType: 'ZZZZ', weightKg: 1, pod: 'SGSIN', isReefer: false },
    ];
    const res = autoStow(loads, [], r);
    const at = Object.fromEntries(res.assignments.map((a) => [a.unitRef, parseCell(a.cell)!]));
    expect(res.unplaced).toEqual([{ unitRef: 'X', reason: 'unknown ISO type' }]);
    expect(at.RF.bay).toBe(7);
    // Every placement passes the rules as one plan, with no overstow.
    const final = res.assignments.map((a) => occ(a.cell, a.unitRef, { pod: loads.find((l) => l.unitRef === a.unitRef)!.pod, isReefer: a.unitRef === 'RF' }));
    expect(checkPlan(final, r).filter((x) => x.level === 'error' || x.rule === 'overstow')).toEqual([]);
    // The heavy INNSA box goes first (lowest), and nothing for SGSIN sits under INNSA cargo in the same stack.
    expect(at.N2.tier).toBe(2);
  });
});
