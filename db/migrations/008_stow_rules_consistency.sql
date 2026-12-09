-- Stowage rules (vessel limits, port rotation), plan versions for concurrent planners, and idempotent writes.

-- 1. Vessel limits used by the stow rules ------------------------------------------------------------
ALTER TABLE vessels
  ADD COLUMN reefer_bays       integer[],            -- bays with reefer plugs; NULL = not recorded (rule not applied)
  ADD COLUMN max_stack_kg_deck integer CHECK (max_stack_kg_deck IS NULL OR max_stack_kg_deck > 0), -- per 20' stack
  ADD COLUMN max_stack_kg_hold integer CHECK (max_stack_kg_hold IS NULL OR max_stack_kg_hold > 0);

-- 2. Port rotation and plan version per call ----------------------------------------------------------
ALTER TABLE vessel_visits
  ADD COLUMN port_rotation text[] NOT NULL DEFAULT '{}', -- next ports after this one, in order (overstow checks)
  -- Bumped by every change to the call's plan (BAPLIE, stow plan, auto-stow, crane split, rotation).
  -- Planners send the version they were looking at; a stale one is refused instead of overwriting a colleague's work.
  ADD COLUMN plan_version integer NOT NULL DEFAULT 0;

-- 3. Idempotency keys ----------------------------------------------------------------------------------
-- A client that resends a write after a network failure (gate lane, device, integration) sends the same
-- Idempotency-Key and gets the first answer back instead of a second change.
CREATE TABLE idempotency_keys (
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  key            text NOT NULL CHECK (length(key) BETWEEN 8 AND 200),
  subject        text NOT NULL,          -- token subject: a key belongs to one caller
  method         text NOT NULL,
  path           text NOT NULL,
  request_hash   text NOT NULL,
  status         text NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS','DONE')),
  response_code  integer,
  response_body  jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, subject, key)
);
CREATE INDEX idempotency_keys_age ON idempotency_keys (created_at);

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON idempotency_keys USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant());
