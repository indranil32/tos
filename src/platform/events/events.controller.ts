import { Controller, Get, Query } from '@nestjs/common';
import { RequestContext, ROLES } from '../context';
import { Ctx, Roles } from '../auth/decorators';
import { DatabaseService } from '../db/database.service';

/**
 * Event feed for API consumers that poll instead of receiving webhooks.
 * Every EDI message in the catalogue has an event here (see api/asyncapi.yaml).
 */
@Controller('v1/events')
export class EventsController {
  constructor(private readonly db: DatabaseService) {}

  @Get()
  @Roles(ROLES.viewer, ROLES.edi, ROLES.operator, ROLES.planner, ROLES.billing, ROLES.gate)
  /**
   * Keyset paging (never OFFSET, which gets slower with every page on millions of rows):
   * - after=<id>: oldest first from there (consumers catching up);
   * - before=<id> or newest=true: newest first, older pages with before=<nextBefore>.
   */
  list(
    @Ctx() ctx: RequestContext,
    @Query('after') after?: string,
    @Query('before') before?: string,
    @Query('newest') newest?: string,
    @Query('type') type?: string,
    @Query('limit') limit?: string,
  ) {
    const n = Math.min(Math.max(Number(limit ?? 500) || 500, 1), 500);
    const desc = before !== undefined || newest === 'true';
    return this.db.tx(ctx, async (tx) => {
      const rows = await tx.many(
        `SELECT e.id, e.event_type AS type, e.aggregate_type, e.aggregate_id, f.code AS facility, e.payload, e.actor, e.occurred_at
           FROM outbox_events e LEFT JOIN facilities f ON f.id = e.facility_id
          WHERE ${desc ? '($1::bigint IS NULL OR e.id < $1)' : 'e.id > coalesce($1::bigint, 0)'}
            AND ($2::text IS NULL OR e.event_type = $2)
            AND ($3::text[] IS NULL OR f.code = ANY($3))
          ORDER BY e.id ${desc ? 'DESC' : ''} LIMIT ${n}`,
        [desc ? (before ? Number(before) : null) : (after ? Number(after) : null), type ?? null, ctx.allowedFacilities ?? null],
      );
      const events = rows.map((r) => ({ ...r, id: Number(r.id) }));
      return {
        events,
        ...(desc && events.length === n ? { nextBefore: events[events.length - 1].id } : {}),
        ...(!desc && events.length === n ? { nextAfter: events[events.length - 1].id } : {}),
      };
    });
  }
}
