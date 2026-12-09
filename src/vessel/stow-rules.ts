/**
 * Stowage rules and automatic stowage for loads, free of database code.
 *
 * The picture checked is the vessel as it leaves this port: cargo remaining on board and restows (back in their
 * cells), units already loaded, and planned loads. Cells of units discharged here count as empty.
 *
 * Errors (a plan that breaks one is refused):
 *  - support: a unit stands on the tier below (hold bottom 02, deck bottom on the hatch cover, tier 82);
 *    a 40'/45' needs a 40' below it or both 20' stacks below it filled; a 20' never stands on a 40';
 *  - reefer: a reefer unit goes only in a bay with plugs (when the vessel's reefer bays are recorded);
 *  - weight: the weight of each 20' stack (deck and hold separately; a 40' counts half on each) stays within the
 *    vessel's limit (when recorded).
 * Warnings (shown to the planner, not refused):
 *  - overstow: a unit for a later port of discharge sits above one for an earlier port (needs the port rotation);
 *  - hatch cover: deck cargo for a later port over hold cargo for an earlier port in the same hatch;
 *  - heavy on light: a unit more than 5 t heavier than the one it stands on.
 */
import { Cell, hatchOf, parseCell, physicalBays, sizeOfIso } from './stowage';

export interface Occupant {
  cell: Cell;
  unitRef: string;
  size: '20' | '40' | '45' | null;
  weightKg: number | null;
  pod: string | null;
  isReefer: boolean;
  /** ROB and RESTOW stay on board; LOADED and LOAD go on here. */
  kind: 'ROB' | 'RESTOW' | 'LOADED' | 'LOAD';
}

export interface VesselRules {
  maxBay: number;
  maxRow: number;
  holdTiers: number;
  deckTiers: number;
  /** Bays with reefer plugs (odd or even). null = not recorded, so the rule is not applied. */
  reeferBays: number[] | null;
  maxStackKgDeck: number | null;
  maxStackKgHold: number | null;
  /** Next ports of call after this one, in order. Empty = unknown, so overstow is not checked. */
  rotation: string[];
}

export interface Finding {
  unitRef: string;
  cell: string;
  level: 'error' | 'warning';
  rule: 'support' | 'size' | 'reefer' | 'weight' | 'overstow' | 'hatch_cover' | 'heavy_on_light';
  message: string;
}

const HEAVY_GAP_KG = 5000;

function bottomTier(deck: boolean) {
  return deck ? 82 : 2;
}

/** Occupants of a physical 20' position (odd bay, row, tier). A 40' in bay 02 occupies 01 and 03. */
function occupantsAt(all: Occupant[], oddBay: number, row: number, tier: number): Occupant[] {
  return all.filter((o) => o.cell.row === row && o.cell.tier === tier && physicalBays(o.cell.bay).includes(oddBay));
}

export function podRank(rules: VesselRules, pod: string | null): number | null {
  if (!pod || !rules.rotation.length) return null;
  const i = rules.rotation.indexOf(pod);
  return i < 0 ? null : i;
}

/** Problems with one unit in the final picture. */
export function checkOccupant(o: Occupant, all: Occupant[], rules: VesselRules): Finding[] {
  const out: Finding[] = [];
  const add = (level: Finding['level'], rule: Finding['rule'], message: string) =>
    out.push({ unitRef: o.unitRef, cell: o.cell.cell, level, rule, message });
  const c = o.cell;
  const long = c.bay % 2 === 0;

  // Support
  if (c.tier > bottomTier(c.deck)) {
    const below = physicalBays(c.bay).map((b) => occupantsAt(all, b, c.row, c.tier - 2).filter((x) => x !== o));
    if (long) {
      const forty = below[0].find((x) => x.cell.bay === c.bay);
      if (!forty && !(below[0].length && below[1].length)) add('error', 'support', `a ${o.size ?? '40'}' needs a 40' or two 20's under it`);
    } else {
      if (!below[0].length) add('error', 'support', 'nothing under this cell: the unit would float');
      else if (below[0].some((x) => x.cell.bay % 2 === 0)) add('error', 'support', "a 20' cannot stand on a 40'");
    }
  }
  // Reefer
  if (o.isReefer && rules.reeferBays && !physicalBays(c.bay).every((b) => rules.reeferBays!.includes(b) || rules.reeferBays!.includes(c.bay))) {
    add('error', 'reefer', `bay ${c.bay} has no reefer plugs`);
  }
  // Overstow and heavy on light, against what this unit stands on
  const under = physicalBays(c.bay).flatMap((b) => {
    const r: Occupant[] = [];
    for (let t = c.tier - 2; t >= bottomTier(c.deck); t -= 2) r.push(...occupantsAt(all, b, c.row, t));
    return r;
  }).filter((x, i, arr) => x !== o && arr.indexOf(x) === i);
  const mine = podRank(rules, o.pod);
  if (mine !== null) {
    const blocked = under.filter((x) => { const r = podRank(rules, x.pod); return r !== null && r < mine; });
    if (blocked.length) add('warning', 'overstow', `for ${o.pod}, above ${blocked.map((x) => `${x.unitRef} for ${x.pod}`).slice(0, 3).join(', ')}`);
    if (c.deck) {
      const hold = all.filter((x) => !x.cell.deck && x.cell.hatch === c.hatch && (() => { const r = podRank(rules, x.pod); return r !== null && r < mine; })());
      if (hold.length) add('warning', 'hatch_cover', `deck cargo for ${o.pod} over ${hold.length} hold unit(s) for earlier ports in this hatch`);
    }
  }
  const direct = under.filter((x) => x.cell.tier === c.tier - 2);
  if (o.weightKg && direct.some((x) => x.weightKg !== null && o.weightKg! - x.weightKg > HEAVY_GAP_KG)) {
    add('warning', 'heavy_on_light', `${Math.round(o.weightKg / 1000)} t on a lighter unit`);
  }
  return out;
}

/** 20' stack weights (odd bay, row, deck/hold) over the limit. */
export function checkStackWeights(all: Occupant[], rules: VesselRules): Finding[] {
  const totals = new Map<string, { kg: number; deck: boolean; members: Occupant[] }>();
  for (const o of all) {
    if (!o.weightKg) continue;
    const bays = physicalBays(o.cell.bay);
    for (const b of bays) {
      const k = `${b}|${o.cell.row}|${o.cell.deck ? 'D' : 'H'}`;
      const e = totals.get(k) ?? { kg: 0, deck: o.cell.deck, members: [] };
      e.kg += o.weightKg / bays.length;
      e.members.push(o);
      totals.set(k, e);
    }
  }
  const out: Finding[] = [];
  for (const [k, e] of totals) {
    const limit = e.deck ? rules.maxStackKgDeck : rules.maxStackKgHold;
    if (!limit || e.kg <= limit) continue;
    const top = e.members.sort((a, b) => b.cell.tier - a.cell.tier)[0];
    const [bay, row] = k.split('|');
    out.push({
      unitRef: top.unitRef, cell: top.cell.cell, level: 'error', rule: 'weight',
      message: `${e.deck ? 'deck' : 'hold'} stack bay ${bay} row ${row} weighs ${Math.round(e.kg / 100) / 10} t, over the ${limit / 1000} t limit`,
    });
  }
  return out;
}

/** Every finding for the plan. Only LOAD units are judged (cargo already on board is as it is), plus stack weights. */
export function checkPlan(all: Occupant[], rules: VesselRules): Finding[] {
  return [
    ...all.filter((o) => o.kind === 'LOAD').flatMap((o) => checkOccupant(o, all, rules)),
    ...checkStackWeights(all, rules).filter((f) => all.some((o) => o.kind === 'LOAD' && o.unitRef === f.unitRef) || f.level === 'error'),
  ];
}

export interface LoadUnit {
  unitRef: string;
  isoType: string | null;
  weightKg: number | null;
  pod: string | null;
  isReefer: boolean;
}

export interface AutoStowResult {
  assignments: { unitRef: string; cell: string; warnings: string[] }[];
  unplaced: { unitRef: string; reason: string }[];
}

/**
 * Greedy automatic stowage. Loads go in order of port (latest port first, so it ends up lowest), then heaviest first.
 * Each takes the free, supported cell with the lowest score: no overstow, then same-port block stowage in a hatch,
 * then low tiers, hold before deck. Every placement passes the same rules as a manual plan.
 */
export function autoStow(loads: LoadUnit[], fixed: Occupant[], rules: VesselRules): AutoStowResult {
  const all = [...fixed];
  const assignments: AutoStowResult['assignments'] = [];
  const unplaced: AutoStowResult['unplaced'] = [];
  const rank = (pod: string | null) => podRank(rules, pod) ?? -1;
  const order = [...loads].sort((a, b) => rank(b.pod) - rank(a.pod) || (b.weightKg ?? 0) - (a.weightKg ?? 0) || a.unitRef.localeCompare(b.unitRef));

  const rows = Array.from({ length: Math.max(rules.maxRow, 1) }, (_, i) => i + 1);
  const holdTiers = Array.from({ length: rules.holdTiers }, (_, i) => 2 + 2 * i);
  const deckTiers = Array.from({ length: rules.deckTiers }, (_, i) => 82 + 2 * i);

  for (const u of order) {
    const size = sizeOfIso(u.isoType);
    if (!size) { unplaced.push({ unitRef: u.unitRef, reason: 'unknown ISO type' }); continue; }
    const bays: number[] = [];
    for (let b = 1; b <= rules.maxBay; b++) if (size === '20' ? b % 2 === 1 : b % 2 === 0 && b + 1 <= rules.maxBay + 1) bays.push(b);
    let best: { cell: Cell; score: number; warnings: string[] } | null = null;
    for (const bay of bays) {
      for (const row of rows) {
        for (const tier of [...holdTiers, ...deckTiers]) {
          const cell = parseCell(`${String(bay).padStart(3, '0')}${String(row).padStart(2, '0')}${String(tier).padStart(2, '0')}`)!;
          if (physicalBays(bay).some((b) => occupantsAt(all, b, row, tier).length)) continue;
          const o: Occupant = { cell, unitRef: u.unitRef, size, weightKg: u.weightKg, pod: u.pod, isReefer: u.isReefer, kind: 'LOAD' };
          const trial = [...all, o];
          const findings = [...checkOccupant(o, trial, rules), ...checkStackWeights(trial, rules).filter((f) => f.level === 'error' && trial.includes(o))];
          if (findings.some((f) => f.level === 'error')) continue;
          const warns = findings.filter((f) => f.level === 'warning');
          const samePortInHatch = all.filter((x) => x.cell.hatch === hatchOf(bay) && x.pod === u.pod && x.kind !== 'ROB').length;
          const score =
            warns.filter((w) => w.rule === 'overstow' || w.rule === 'hatch_cover').length * 1000
            + warns.filter((w) => w.rule === 'heavy_on_light').length * 200
            - Math.min(samePortInHatch, 10) * 20
            + (cell.deck ? 50 + (tier - 82) * 5 : tier * 5)
            + (!u.isReefer && rules.reeferBays?.includes(bay) ? 30 : 0)
            + bay * 0.01 + row * 0.001;
          if (!best || score < best.score) best = { cell, score, warnings: warns.map((w) => w.message) };
        }
      }
    }
    if (!best) {
      unplaced.push({ unitRef: u.unitRef, reason: u.isReefer && rules.reeferBays ? 'no free reefer cell that follows the rules' : 'no free cell that follows the rules' });
      continue;
    }
    all.push({ cell: best.cell, unitRef: u.unitRef, size, weightKg: u.weightKg, pod: u.pod, isReefer: u.isReefer, kind: 'LOAD' });
    assignments.push({ unitRef: u.unitRef, cell: best.cell.cell, warnings: best.warnings });
  }
  return { assignments, unplaced };
}
