import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, FacilityScoped, Roles } from '../platform/auth/decorators';
import { RequestContext, ROLES } from '../platform/context';
import { DatabaseService } from '../platform/db/database.service';
import { ApiError } from '../platform/errors';
import { EventsService } from '../platform/events/events.service';
import { currentFacility } from '../platform/facility';
import { isoDateTime, parse } from '../platform/validation';
import { DischargeBody, LoadBody, LoadListItem, VesselService } from './vessel.service';

const VesselBody = z.object({
  imo: z.string().regex(/^[0-9]{7}$/),
  name: z.string().min(1),
  callSign: z.string().optional(),
  vesselType: z.enum(['CONTAINER', 'GENERAL_CARGO', 'RORO', 'TANKER', 'BULK', 'CRUISE', 'OTHER']).default('CONTAINER'),
  loaM: z.number().positive().optional(),
  beamM: z.number().positive().optional(),
  maxDraftM: z.number().positive().optional(),
  maxBay: z.number().int().min(1).max(199).optional(),
  maxRow: z.number().int().min(0).max(30).optional(),
  holdTiers: z.number().int().min(1).max(15).optional(),
  deckTiers: z.number().int().min(1).max(12).optional(),
  reeferBays: z.array(z.number().int().min(1).max(199)).max(200).optional(),
  maxStackKgDeck: z.number().int().positive().max(400_000).optional(),
  maxStackKgHold: z.number().int().positive().max(400_000).optional(),
});
const ProfileBody = VesselBody.omit({ imo: true, name: true, vesselType: true }).extend({
  name: z.string().min(1).optional(),
  vesselType: VesselBody.shape.vesselType.optional(),
});
const VESSEL_COLS = `id, imo, name, call_sign AS "callSign", vessel_type AS "vesselType", loa_m::float AS "loaM", beam_m::float AS "beamM",
  max_draft_m::float AS "maxDraftM", max_bay AS "maxBay", max_row AS "maxRow", hold_tiers AS "holdTiers", deck_tiers AS "deckTiers",
  reefer_bays AS "reeferBays", max_stack_kg_deck AS "maxStackKgDeck", max_stack_kg_hold AS "maxStackKgHold"`;

const VisitBody = z.object({
  visitRef: z.string().min(1).max(30),
  imo: z.string().regex(/^[0-9]{7}$/),
  lineOperator: z.string().optional(),
  voyageIn: z.string().optional(),
  voyageOut: z.string().optional(),
  berth: z.string().optional(),
  eta: isoDateTime.optional(),
  etd: isoDateTime.optional(),
});

@Controller('v1/vessels')
export class VesselsController {
  constructor(private readonly db: DatabaseService) {}

  @Post()
  @Roles(ROLES.planner)
  create(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    const b = parse(VesselBody, body);
    return this.db.tx(ctx, (tx) =>
      tx.one(
        `INSERT INTO vessels (tenant_id, imo, name, call_sign, vessel_type, loa_m, beam_m, max_draft_m, max_bay, max_row, hold_tiers, deck_tiers)
         VALUES (current_tenant(), $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${VESSEL_COLS}`,
        [b.imo, b.name, b.callSign ?? null, b.vesselType, b.loaM ?? null, b.beamM ?? null, b.maxDraftM ?? null,
         b.maxBay ?? null, b.maxRow ?? null, b.holdTiers ?? null, b.deckTiers ?? null],
      ),
    );
  }

  @Get()
  list(@Ctx() ctx: RequestContext) {
    return this.db.tx(ctx, (tx) => tx.many(`SELECT ${VESSEL_COLS} FROM vessels ORDER BY name`));
  }

  /** Update particulars and the bay-plan profile (fields left out are kept). */
  @Put(':imo')
  @Roles(ROLES.planner)
  update(@Ctx() ctx: RequestContext, @Param('imo') imo: string, @Body() body: unknown) {
    const b = parse(ProfileBody, body);
    return this.db.tx(ctx, async (tx) => {
      await tx.must('SELECT id FROM vessels WHERE imo = $1', [imo], `Vessel IMO ${imo}`);
      return tx.one(
        `UPDATE vessels SET name = coalesce($2, name), call_sign = coalesce($3, call_sign), vessel_type = coalesce($4, vessel_type),
                loa_m = coalesce($5, loa_m), beam_m = coalesce($6, beam_m), max_draft_m = coalesce($7, max_draft_m),
                max_bay = coalesce($8, max_bay), max_row = coalesce($9, max_row), hold_tiers = coalesce($10, hold_tiers),
                deck_tiers = coalesce($11, deck_tiers), reefer_bays = coalesce($12, reefer_bays),
                max_stack_kg_deck = coalesce($13, max_stack_kg_deck), max_stack_kg_hold = coalesce($14, max_stack_kg_hold)
          WHERE imo = $1 RETURNING ${VESSEL_COLS}`,
        [imo, b.name ?? null, b.callSign ?? null, b.vesselType ?? null, b.loaM ?? null, b.beamM ?? null, b.maxDraftM ?? null,
         b.maxBay ?? null, b.maxRow ?? null, b.holdTiers ?? null, b.deckTiers ?? null, b.reeferBays ?? null,
         b.maxStackKgDeck ?? null, b.maxStackKgHold ?? null],
      );
    });
  }
}

/** Vessel visits (berth/port call). Maps to BERMAN/CALINF in, VESDEP out (see docs/edi-api-catalogue.md). */
@Controller('v1/visits')
@FacilityScoped()
export class VisitsController {
  constructor(private readonly db: DatabaseService, private readonly events: EventsService, private readonly vessels: VesselService) {}

  @Post()
  @Roles(ROLES.planner)
  create(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    const b = parse(VisitBody, body);
    return this.db.tx(ctx, async (tx) => {
      const f = await currentFacility(tx, ctx);
      const v = await tx.must('SELECT id FROM vessels WHERE imo = $1', [b.imo], `Vessel IMO ${b.imo}`);
      const op = b.lineOperator
        ? await tx.must('SELECT id FROM partners WHERE code = $1', [b.lineOperator], `Partner ${b.lineOperator}`)
        : null;
      const visit = await tx.one(
        `INSERT INTO vessel_visits (tenant_id, facility_id, vessel_id, visit_ref, line_operator_id, voyage_in, voyage_out, berth, eta, etd)
         VALUES (current_tenant(), $1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING id, visit_ref AS "visitRef", phase, voyage_in AS "voyageIn", voyage_out AS "voyageOut", berth, eta, etd`,
        [f.id, v.id, b.visitRef, op?.id ?? null, b.voyageIn ?? null, b.voyageOut ?? null, b.berth ?? null, b.eta ?? null, b.etd ?? null],
      );
      await this.events.emit(tx, ctx, {
        type: 'vessel-call.updated', aggregateType: 'vessel_visit', aggregateId: visit.id, facilityId: f.id,
        payload: { visitRef: b.visitRef, imo: b.imo, phase: 'PLANNED', eta: b.eta ?? null },
      });
      return visit;
    });
  }

  /** Vessel visits of the facility, newest first (list screen). */
  @Get()
  list(@Ctx() ctx: RequestContext) {
    return this.db.tx(ctx, async (tx) => {
      const f = await currentFacility(tx, ctx);
      return tx.many(
        `SELECT v.id, v.visit_ref AS "visitRef", v.phase, s.imo, s.name AS "vesselName", s.vessel_type AS "vesselType",
                p.code AS "lineOperator", v.voyage_in AS "voyageIn", v.voyage_out AS "voyageOut", v.berth,
                v.eta, v.etb, v.etd, v.ata, v.atd, v.created_at AS "createdAt",
                count(w.*) FILTER (WHERE w.status = 'PLANNED')::int AS "plannedMoves",
                count(w.*) FILTER (WHERE w.status = 'COMPLETED')::int AS "completedMoves",
                count(w.*) FILTER (WHERE w.status = 'COMPLETED' AND w.move_kind = 'DISCHARGE')::int AS "discharged",
                count(w.*) FILTER (WHERE w.status = 'COMPLETED' AND w.move_kind = 'LOAD')::int AS "loaded"
           FROM vessel_visits v JOIN vessels s ON s.id = v.vessel_id
           LEFT JOIN partners p ON p.id = v.line_operator_id
           LEFT JOIN work_instructions w ON w.visit_id = v.id
          WHERE v.facility_id = $1
          GROUP BY v.id, s.id, p.code ORDER BY coalesce(v.ata, v.eta, v.created_at) DESC LIMIT 2000`,
        [f.id],
      );
    });
  }

  @Get(':id')
  get(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.db.tx(ctx, async (tx) => {
      const f = await currentFacility(tx, ctx);
      return tx.must(
        `SELECT v.id, v.visit_ref AS "visitRef", v.phase, s.imo, s.name AS "vesselName", s.vessel_type AS "vesselType",
                (SELECT p.code FROM partners p WHERE p.id = v.line_operator_id) AS "lineOperator", v.voyage_in AS "voyageIn",
                v.voyage_out AS "voyageOut", v.berth, v.eta, v.etd, v.ata, v.atd, v.etb, v.quay_from_m::float AS "quayFromM",
                v.side_to AS "sideTo", v.moves_per_hour::float AS "movesPerHour", s.loa_m::float AS "loaM",
                (SELECT count(*)::int FROM vessel_stow st WHERE st.visit_id = v.id) AS "stowCells",
                (SELECT count(*)::int FROM work_instructions w WHERE w.visit_id = v.id AND w.status = 'PLANNED') AS "plannedMoves",
                (SELECT count(*)::int FROM work_instructions w WHERE w.visit_id = v.id AND w.status = 'COMPLETED') AS "completedMoves"
           FROM vessel_visits v JOIN vessels s ON s.id = v.vessel_id WHERE v.id = $1 AND v.facility_id = $2`,
        [id, f.id],
        'Vessel visit',
      );
    });
  }

  @Post(':id/arrive')
  @Roles(ROLES.planner, ROLES.operator)
  arrive(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const b = parse(z.object({ ata: isoDateTime.optional(), berth: z.string().optional() }), body);
    return this.transition(ctx, id, ['PLANNED'], 'ARRIVED', 'vessel.arrived', { ata: b.ata ?? new Date().toISOString(), berth: b.berth });
  }

  @Post(':id/depart')
  @Roles(ROLES.planner, ROLES.operator)
  depart(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const b = parse(z.object({ atd: isoDateTime.optional() }), body);
    return this.transition(ctx, id, ['ARRIVED', 'WORKING', 'COMPLETED'], 'DEPARTED', 'vessel.departed', { atd: b.atd ?? new Date().toISOString() });
  }

  /** Load/discharge list. API twin of COPRAR. */
  @Post(':id/load-lists')
  @Roles(ROLES.planner, ROLES.edi)
  loadList(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const b = parse(z.object({ items: z.array(LoadListItem).min(1).max(5000) }), body);
    return this.db.tx(ctx, async (tx) => this.vessels.applyLoadList(tx, ctx, await currentFacility(tx, ctx), id, b.items));
  }

  /** Discharge confirmation from the quay (crane/checker). */
  @Post(':id/discharges')
  @Roles(ROLES.operator)
  discharge(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const b = parse(DischargeBody, body);
    return this.db.tx(ctx, async (tx) => this.vessels.discharge(tx, ctx, await currentFacility(tx, ctx), id, b));
  }

  /** Load confirmation from the quay. Blocks packed containers without VGM (SOLAS) and units on hold. */
  @Post(':id/loads')
  @Roles(ROLES.operator)
  load(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const b = parse(LoadBody, body);
    return this.db.tx(ctx, async (tx) => this.vessels.load(tx, ctx, await currentFacility(tx, ctx), id, b));
  }

  /** Completed vessel moves. API twin of COARRI. */
  @Get(':id/moves')
  moves(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.db.tx(ctx, async (tx) => {
      const f = await currentFacility(tx, ctx);
      await this.vessels.visit(tx, f, id);
      return tx.many(
        `SELECT w.id, w.move_kind AS "moveKind", w.status, w.from_position AS "fromPosition", w.to_position AS "toPosition",
                w.che_id AS "cheId", w.completed_at AS "completedAt", u.unit_ref AS "unitRef", u.cargo_kind AS "cargoKind",
                u.iso_type AS "isoType", u.freight_kind AS "freightKind", u.gross_weight_kg AS "grossWeightKg"
           FROM work_instructions w JOIN units u ON u.id = w.unit_id
          WHERE w.visit_id = $1 ORDER BY w.completed_at NULLS LAST, u.unit_ref`,
        [id],
      );
    });
  }

  private transition(ctx: RequestContext, id: string, from: string[], to: string, event: string, data: Record<string, unknown>) {
    return this.db.tx(ctx, async (tx) => {
      const f = await currentFacility(tx, ctx);
      const v = await this.vessels.visit(tx, f, id, true);
      if (!from.includes(v.phase)) throw ApiError.conflict('invalid_phase', `Cannot move visit from ${v.phase} to ${to}`);
      const col = to === 'ARRIVED' ? 'ata' : 'atd';
      await tx.exec(
        `UPDATE vessel_visits SET phase = $2, ${col} = $3, berth = coalesce($4, berth) WHERE id = $1`,
        [id, to, data[col], (data.berth as string | undefined) ?? null],
      );
      const closing = to === 'DEPARTED' ? await this.vessels.closeOnDeparture(tx, id, data.atd as string) : {};
      await this.events.emit(tx, ctx, {
        type: event, aggregateType: 'vessel_visit', aggregateId: id, facilityId: f.id,
        payload: { visitRef: v.visit_ref, imo: v.imo, ...data, ...closing },
      });
      return { id, visitRef: v.visit_ref, phase: to, ...data, ...closing };
    });
  }
}
