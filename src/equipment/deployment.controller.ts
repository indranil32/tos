import { Body, Controller, Delete, Get, Param, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { Ctx, FacilityScoped, Roles } from '../platform/auth/decorators';
import { RequestContext, ROLES } from '../platform/context';
import { DatabaseService } from '../platform/db/database.service';
import { ApiError } from '../platform/errors';
import { currentFacility } from '../platform/facility';
import { code, isoDateTime, parse } from '../platform/validation';
import { DeploymentService } from './deployment.service';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');
const version = z.number().int().nonnegative().optional();
const PlanBody = z.object({ shift: code, date, notes: z.string().max(500).optional() });
const DeploymentBody = z.object({
  equipment: code,
  workQueue: code.nullish(),
  gang: code.nullish(),
  operator: z.string().trim().min(1).max(80).nullish(),
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
  movesPerHour: z.number().positive().max(200).nullish(),
  note: z.string().max(200).nullish(),
  planVersion: version,
});
const CopyBody = z.object({ fromPlanId: z.string().uuid(), planVersion: version });
const VersionBody = z.object({ planVersion: version });
const uuid = (id: string, what: string) => {
  if (!z.string().uuid().safeParse(id).success) throw ApiError.notFound(what);
  return id;
};

/**
 * Shift plans: which machines, gangs and operators work where, hour by hour, and the capacity that gives
 * against the vessel, yard, gate and rail work ahead.
 */
@Controller('v1')
@FacilityScoped()
export class DeploymentController {
  constructor(
    private readonly db: DatabaseService,
    private readonly deployments: DeploymentService,
  ) {}

  @Post('shift-plans')
  @Roles(ROLES.planner)
  create(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    const b = parse(PlanBody, body);
    return this.db.tx(ctx, async (tx) => this.deployments.createPlan(tx, ctx, await currentFacility(tx, ctx), b.shift, b.date, b.notes));
  }

  @Get('shift-plans')
  list(@Ctx() ctx: RequestContext, @Query('from') from?: string, @Query('to') to?: string) {
    const today = new Date().toISOString().slice(0, 10);
    const f0 = date.parse(from ?? today);
    const t0 = date.parse(to ?? f0);
    if (Date.parse(t0) - Date.parse(f0) > 62 * 86_400_000) throw ApiError.invalid('At most 62 days at a time');
    return this.db.tx(ctx, async (tx) => this.deployments.listPlans(tx, await currentFacility(tx, ctx), f0, t0));
  }

  @Get('shift-plans/:id')
  one(@Ctx() ctx: RequestContext, @Param('id') id: string) {
    return this.db.tx(ctx, async (tx) => this.deployments.plan(tx, await currentFacility(tx, ctx), uuid(id, 'Shift plan')));
  }

  @Post('shift-plans/:id/deployments')
  @Roles(ROLES.planner)
  add(@Ctx() ctx: RequestContext, @Param('id') id: string, @Body() body: unknown) {
    const { planVersion, ...b } = parse(DeploymentBody, body);
    return this.db.tx(ctx, async (tx) => this.deployments.addDeployment(tx, ctx, await currentFacility(tx, ctx), uuid(id, 'Shift plan'), b, planVersion));
  }

  @Put('shift-plans/:id/deployments/:depId')
  @Roles(ROLES.planner)
  replace(@Ctx() ctx: RequestContext, @Param('id') id: string, @Param('depId') depId: string, @Body() body: unknown) {
    const { planVersion, ...b } = parse(DeploymentBody, body);
    return this.db.tx(ctx, async (tx) =>
      this.deployments.addDeployment(tx, ctx, await currentFacility(tx, ctx), uuid(id, 'Shift plan'), b, planVersion, uuid(depId, 'Deployment')));
  }

  @Delete('shift-plans/:id/deployments/:depId')
  @Roles(ROLES.planner)
  remove(@Ctx() ctx: RequestContext, @Param('id') id: string, @Param('depId') depId: string, @Query('planVersion') v?: string) {
    const expected = v === undefined ? undefined : z.coerce.number().int().nonnegative().parse(v);
    return this.db.tx(ctx, async (tx) =>
      this.deployments.removeDeployment(tx, ctx, await currentFacility(tx, ctx), uuid(id, 'Shift plan'), uuid(depId, 'Deployment'), expected));
  }

  @Post('shift-plans/:id/copy')
  @Roles(ROLES.planner)
  copy(@Ctx() ctx: RequestContext, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(CopyBody, body);
    return this.db.tx(ctx, async (tx) => this.deployments.copy(tx, ctx, await currentFacility(tx, ctx), uuid(id, 'Shift plan'), b.fromPlanId, b.planVersion));
  }

  @Post('shift-plans/:id/publish')
  @Roles(ROLES.planner)
  publish(@Ctx() ctx: RequestContext, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(VersionBody, body);
    return this.db.tx(ctx, async (tx) => this.deployments.setStatus(tx, ctx, await currentFacility(tx, ctx), uuid(id, 'Shift plan'), 'PUBLISHED', b.planVersion));
  }

  @Post('shift-plans/:id/close')
  @Roles(ROLES.planner)
  close(@Ctx() ctx: RequestContext, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(VersionBody, body);
    return this.db.tx(ctx, async (tx) => this.deployments.setStatus(tx, ctx, await currentFacility(tx, ctx), uuid(id, 'Shift plan'), 'CLOSED', b.planVersion));
  }

  /** Hourly capacity against demand. `from` defaults to now; up to 72 hours. */
  @Get('capacity')
  capacity(@Ctx() ctx: RequestContext, @Query('from') from?: string, @Query('hours') hours?: string) {
    const h = z.coerce.number().int().min(1).max(72).parse(hours ?? 24);
    const f0 = from === undefined ? undefined : isoDateTime.parse(from);
    return this.db.tx(ctx, async (tx) => this.deployments.capacity(tx, await currentFacility(tx, ctx), f0, h));
  }
}
