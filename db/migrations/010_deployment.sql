-- Equipment and labour deployment per shift, for the hourly capacity view and dispatch.
--
-- A shift plan is one dated occurrence of a shift (DAY on 2026-12-10). Its deployments put a machine, and
-- optionally a gang and an operator, on a point of work (a work queue) for a time window. A machine or gang
-- can be in one place at a time: the service locks the machine's (and gang's) row and checks for overlaps
-- across all plans, so two planners deploying the same machine at once are serialised and one is refused.

-- 1. Productivity ----------------------------------------------------------------------------------------
-- Moves per hour a machine sustains; NULL = the default for its kind (see deployment.service.ts).
ALTER TABLE equipment ADD COLUMN moves_per_hour numeric(5,1) CHECK (moves_per_hour IS NULL OR moves_per_hour > 0);

-- 2. Shift plans -----------------------------------------------------------------------------------------
CREATE TABLE shift_plans (
  id            uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  facility_id   uuid NOT NULL REFERENCES facilities(id),
  shift_id      uuid NOT NULL REFERENCES shifts(id),
  work_date     date NOT NULL,                 -- local date the shift starts on
  starts_at     timestamptz NOT NULL,          -- resolved in the facility's time zone
  ends_at       timestamptz NOT NULL,
  status        text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','PUBLISHED','CLOSED')),
  version       integer NOT NULL DEFAULT 0,    -- optimistic locking: bumped by every change to the plan
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  published_by  text,
  CHECK (ends_at > starts_at),
  UNIQUE (facility_id, shift_id, work_date)
);
CREATE INDEX shift_plans_window ON shift_plans (facility_id, starts_at);
CREATE INDEX shift_plans_shift  ON shift_plans (shift_id);

-- 3. Deployments ------------------------------------------------------------------------------------------
CREATE TABLE deployments (
  id              uuid PRIMARY KEY DEFAULT uuid_v7(),
  tenant_id       uuid NOT NULL REFERENCES tenants(id),
  facility_id     uuid NOT NULL REFERENCES facilities(id),
  shift_plan_id   uuid NOT NULL REFERENCES shift_plans(id) ON DELETE CASCADE,
  equipment_id    uuid NOT NULL REFERENCES equipment(id),
  work_queue_id   uuid REFERENCES work_queues(id),   -- point of work; NULL = pooled / general duty
  gang_id         uuid REFERENCES gangs(id),
  operator        text,
  from_at         timestamptz NOT NULL,
  to_at           timestamptz NOT NULL,
  moves_per_hour  numeric(5,1) CHECK (moves_per_hour IS NULL OR moves_per_hour > 0), -- override for this deployment
  note            text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      text,
  CHECK (to_at > from_at)
);
CREATE INDEX deployments_plan      ON deployments (shift_plan_id);
CREATE INDEX deployments_equipment ON deployments (equipment_id, from_at);
CREATE INDEX deployments_window    ON deployments (facility_id, from_at, to_at);
CREATE INDEX deployments_queue     ON deployments (work_queue_id) WHERE work_queue_id IS NOT NULL;
CREATE INDEX deployments_gang      ON deployments (gang_id, from_at) WHERE gang_id IS NOT NULL;
-- Hourly demand reads open moves per visit through wi_visit (009).

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['shift_plans','deployments'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
  END LOOP;
END $$;
