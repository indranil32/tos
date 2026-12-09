-- Database design for scale: millions of units, moves, events and messages per tenant.
-- See docs/database-design.md for the rules behind each change.

-- 1. Time-ordered UUIDs ------------------------------------------------------------------------------
-- Random v4 UUIDs scatter inserts across the whole primary-key index (page splits, cache misses) once a table
-- holds millions of rows. UUIDv7 keeps the same 128-bit, globally unique id but starts with a millisecond
-- timestamp, so new rows land at the right edge of the index. (PostgreSQL 18 has uuidv7(); this is equivalent.)
CREATE OR REPLACE FUNCTION uuid_v7() RETURNS uuid LANGUAGE plpgsql VOLATILE PARALLEL SAFE AS $$
DECLARE
  v bytea := uuid_send(gen_random_uuid());
BEGIN
  v := overlay(v PLACING substring(int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint) FROM 3) FROM 1 FOR 6);
  v := set_byte(v, 6, (get_byte(v, 6) & 15) | 112);   -- version 7; the variant bits stay from v4
  RETURN encode(v, 'hex')::uuid;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['units','work_instructions','gate_transactions','charges','unit_holds','vessel_stow',
                           'invoices','vessel_visits','work_queues','yard_ranges'] LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN id SET DEFAULT uuid_v7()', t);
  END LOOP;
END $$;

-- 2. Indexes for every foreign key and hot query --------------------------------------------------------
-- PostgreSQL does not index foreign keys by itself. Without these, joins and parent deletes scan whole tables.
-- Indexes lead with facility_id where queries filter by facility (one facility belongs to one tenant).

-- Units: history grows forever, so live rows get partial indexes that stay small.
CREATE INDEX units_visit_in   ON units (visit_in_id)  WHERE visit_in_id IS NOT NULL;
CREATE INDEX units_visit_out  ON units (visit_out_id) WHERE visit_out_id IS NOT NULL;
CREATE INDEX units_line       ON units (line_operator_id) WHERE line_operator_id IS NOT NULL;
CREATE INDEX units_in_yard    ON units (facility_id, cargo_kind) INCLUDE (yard_block_id, yard_position) WHERE state = 'IN_YARD';
CREATE INDEX units_live_state ON units (facility_id, time_in DESC) WHERE state <> 'DEPARTED';  -- live lists, newest first
CREATE INDEX units_departed   ON units (facility_id, time_out DESC) WHERE state = 'DEPARTED';
CREATE INDEX unit_holds_unit  ON unit_holds (unit_id);

-- Work instructions: open moves are what operations reads; history is read by visit or unit.
CREATE INDEX wi_unit          ON work_instructions (unit_id) WHERE unit_id IS NOT NULL;
CREATE INDEX wi_visit         ON work_instructions (visit_id, move_kind, status) WHERE visit_id IS NOT NULL;
CREATE INDEX wi_stow          ON work_instructions (stow_id) WHERE stow_id IS NOT NULL;
CREATE INDEX wi_open          ON work_instructions (facility_id, status, created_at DESC) WHERE status IN ('PLANNED','DISPATCHED','IN_PROGRESS');
CREATE INDEX wi_facility_time ON work_instructions (facility_id, created_at DESC);

-- Gate, billing, vessel calls.
CREATE INDEX gate_facility_time ON gate_transactions (facility_id, created_at DESC);
CREATE INDEX gate_unit          ON gate_transactions (unit_id) WHERE unit_id IS NOT NULL;
CREATE INDEX gate_haulier       ON gate_transactions (haulier_id) WHERE haulier_id IS NOT NULL;
CREATE INDEX charges_unit       ON charges (unit_id);
CREATE INDEX charges_invoice    ON charges (invoice_id) WHERE invoice_id IS NOT NULL;
CREATE INDEX charges_tariff     ON charges (tariff_id);
CREATE INDEX charges_facility   ON charges (facility_id, event_at DESC);
CREATE INDEX invoices_facility  ON invoices (facility_id, issued_at DESC);
CREATE INDEX invoices_customer  ON invoices (customer_id);
CREATE INDEX tariffs_facility   ON tariffs (facility_id) WHERE facility_id IS NOT NULL;
CREATE INDEX tariffs_customer   ON tariffs (customer_id) WHERE customer_id IS NOT NULL;
CREATE INDEX visits_vessel      ON vessel_visits (vessel_id);
CREATE INDEX visits_line        ON vessel_visits (line_operator_id) WHERE line_operator_id IS NOT NULL;
CREATE INDEX visits_berth       ON vessel_visits (berth_id) WHERE berth_id IS NOT NULL;
CREATE INDEX visits_open        ON vessel_visits (facility_id, phase) WHERE phase NOT IN ('DEPARTED','CANCELLED');

-- Equipment, queues, terminal model.
CREATE INDEX equipment_pool     ON equipment (pool_id) WHERE pool_id IS NOT NULL;
CREATE INDEX queues_visit       ON work_queues (visit_id) WHERE visit_id IS NOT NULL;
CREATE INDEX queues_equipment   ON work_queues (equipment_id) WHERE equipment_id IS NOT NULL;
CREATE INDEX queues_pool        ON work_queues (pool_id) WHERE pool_id IS NOT NULL;
CREATE INDEX queues_active      ON work_queues (facility_id, priority, created_at) WHERE status = 'ACTIVE';
CREATE INDEX ranges_block       ON yard_ranges (block_id);
CREATE INDEX ranges_visit       ON yard_ranges (visit_id) WHERE visit_id IS NOT NULL;
CREATE INDEX links_to           ON facility_links (to_facility_id);
CREATE INDEX gangs_shift        ON gangs (shift_id) WHERE shift_id IS NOT NULL;
CREATE INDEX facilities_complex ON facilities (complex_id);

-- 3. Invariants the database itself guarantees ----------------------------------------------------------
-- Application checks run under locks, but a constraint holds even against a bug or a forgotten lock.
-- One open move of a kind per unit and call (no double discharge or double load):
CREATE UNIQUE INDEX wi_one_open_vessel_move ON work_instructions (unit_id, visit_id, move_kind)
  WHERE status IN ('PLANNED','DISPATCHED','IN_PROGRESS') AND unit_id IS NOT NULL AND visit_id IS NOT NULL;
-- One open yard move per unit:
CREATE UNIQUE INDEX wi_one_open_yard_move ON work_instructions (unit_id)
  WHERE status IN ('PLANNED','DISPATCHED','IN_PROGRESS') AND move_kind IN ('YARD_SHIFT','HOUSEKEEPING');
-- One live restow per bay-plan cell:
CREATE UNIQUE INDEX wi_one_restow ON work_instructions (stow_id) WHERE stow_id IS NOT NULL AND status <> 'CANCELLED';
-- One planned load per vessel cell (40'/20' overlap is checked by the planner rules under the visit lock):
CREATE UNIQUE INDEX wi_one_load_per_cell ON work_instructions (visit_id, planned_position)
  WHERE move_kind = 'LOAD' AND status IN ('PLANNED','DISPATCHED','IN_PROGRESS') AND planned_position IS NOT NULL;
-- A machine holds at most one job at a time:
CREATE UNIQUE INDEX wi_one_job_per_machine ON work_instructions (equipment_id) WHERE status IN ('DISPATCHED','IN_PROGRESS');
DROP INDEX work_instructions_equipment; -- same rows, now unique
-- Moves are either a unit's or a bay-plan cell's, consistently with their kind:
ALTER TABLE work_instructions ADD CONSTRAINT wi_restow_subject CHECK ((move_kind = 'RESTOW') = (stow_id IS NOT NULL AND unit_id IS NULL));

-- 4. Partitioned append-only logs -------------------------------------------------------------------------
-- outbox_events, edi_messages and equipment_status_log only grow. Monthly range partitions on the insertion
-- time keep each index small, let old months be archived and dropped in one cheap operation, and let queries
-- with a time filter skip old months. A DEFAULT partition guarantees an insert never fails for lack of one.

-- A partition read directly (not through its parent) would bypass the parent's row-level security,
-- so every partition gets the same tenant policy.
CREATE OR REPLACE FUNCTION secure_partition(part text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', part);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', part);
  EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', part);
END $$;

-- Creates the monthly partitions around now. Runs as the schema owner (the app role cannot create tables),
-- and only for the partitioned logs below. The API calls it at start-up and twice a day.
CREATE OR REPLACE FUNCTION ensure_month_partitions(parent regclass, months_back int DEFAULT 1, months_ahead int DEFAULT 3)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  m date;
  made int := 0;
  name text;
BEGIN
  IF parent::text NOT IN ('outbox_events', 'edi_messages', 'equipment_status_log') THEN
    RAISE EXCEPTION 'not a managed partitioned table: %', parent;
  END IF;
  FOR i IN -months_back..months_ahead LOOP
    m := (date_trunc('month', now()) + make_interval(months => i))::date;
    name := format('%s_%s', parent::text, to_char(m, 'YYYYMM'));
    IF to_regclass(name) IS NULL THEN
      EXECUTE format('CREATE TABLE %I PARTITION OF %s FOR VALUES FROM (%L) TO (%L)', name, parent, m, (m + interval '1 month')::date);
      PERFORM secure_partition(name);
      made := made + 1;
    END IF;
  END LOOP;
  RETURN made;
END $$;
REVOKE ALL ON FUNCTION secure_partition(text) FROM PUBLIC;

-- outbox_events ------------------------------------------------------------------------------------------
ALTER TABLE outbox_events RENAME TO outbox_events_old;
ALTER SEQUENCE outbox_events_id_seq OWNED BY NONE;
ALTER INDEX outbox_events_pkey RENAME TO outbox_events_old_pkey;
ALTER INDEX outbox_unpublished RENAME TO outbox_old_unpublished;
DROP TRIGGER outbox_notify ON outbox_events_old;
CREATE TABLE outbox_events (
  id             bigint NOT NULL DEFAULT nextval('outbox_events_id_seq'),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  facility_id    uuid REFERENCES facilities(id),
  event_type     text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id   uuid NOT NULL,
  payload        jsonb NOT NULL,
  actor          text,
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  published_at   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE outbox_events_default PARTITION OF outbox_events DEFAULT;
SELECT secure_partition('outbox_events_default');
SELECT ensure_month_partitions('outbox_events', 24, 3);
INSERT INTO outbox_events (id, tenant_id, facility_id, event_type, aggregate_type, aggregate_id, payload, actor, occurred_at, published_at, created_at)
  SELECT id, tenant_id, facility_id, event_type, aggregate_type, aggregate_id, payload, actor, occurred_at, published_at, occurred_at
    FROM outbox_events_old;
ALTER SEQUENCE outbox_events_id_seq OWNED BY outbox_events.id;
DROP TABLE outbox_events_old;
CREATE INDEX outbox_tenant_id     ON outbox_events (tenant_id, id);
CREATE INDEX outbox_facility_id   ON outbox_events (facility_id, id);
CREATE INDEX outbox_aggregate     ON outbox_events (aggregate_id, id);
CREATE INDEX outbox_unpublished   ON outbox_events (occurred_at) WHERE published_at IS NULL;
CREATE TRIGGER outbox_notify AFTER INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION notify_outbox();

-- edi_messages --------------------------------------------------------------------------------------------
ALTER TABLE edi_messages RENAME TO edi_messages_old;
ALTER INDEX edi_messages_pkey RENAME TO edi_messages_old_pkey;
CREATE TABLE edi_messages (
  id               uuid NOT NULL DEFAULT uuid_v7(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  facility_id      uuid REFERENCES facilities(id),
  direction        text NOT NULL CHECK (direction IN ('IN','OUT')),
  message_type     text NOT NULL,
  interchange_ref  text,
  partner_code     text,
  raw              text NOT NULL,
  status           text NOT NULL CHECK (status IN ('ACCEPTED','REJECTED','GENERATED')),
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
CREATE TABLE edi_messages_default PARTITION OF edi_messages DEFAULT;
SELECT secure_partition('edi_messages_default');
SELECT ensure_month_partitions('edi_messages', 24, 3);
INSERT INTO edi_messages SELECT id, tenant_id, facility_id, direction, message_type, interchange_ref, partner_code, raw, status, error, created_at FROM edi_messages_old;
DROP TABLE edi_messages_old;
CREATE INDEX edi_facility_time ON edi_messages (facility_id, created_at DESC);
CREATE INDEX edi_type_time     ON edi_messages (message_type, created_at DESC);

-- equipment_status_log -----------------------------------------------------------------------------------
ALTER TABLE equipment_status_log RENAME TO equipment_status_log_old;
ALTER SEQUENCE equipment_status_log_id_seq OWNED BY NONE;
ALTER INDEX equipment_status_log_pkey RENAME TO equipment_status_log_old_pkey;
ALTER INDEX equipment_status_log_eq RENAME TO equipment_status_log_old_eq;
CREATE TABLE equipment_status_log (
  id            bigint NOT NULL DEFAULT nextval('equipment_status_log_id_seq'),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  equipment_id  uuid NOT NULL REFERENCES equipment(id),
  status        text NOT NULL,
  reason        text,
  operator      text,
  actor         text,
  at            timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, at)
) PARTITION BY RANGE (at);
CREATE TABLE equipment_status_log_default PARTITION OF equipment_status_log DEFAULT;
SELECT secure_partition('equipment_status_log_default');
SELECT ensure_month_partitions('equipment_status_log', 24, 3);
INSERT INTO equipment_status_log SELECT id, tenant_id, equipment_id, status, reason, operator, actor, at FROM equipment_status_log_old;
ALTER SEQUENCE equipment_status_log_id_seq OWNED BY equipment_status_log.id;
DROP TABLE equipment_status_log_old;
CREATE INDEX equipment_status_log_eq ON equipment_status_log (equipment_id, at DESC);

-- Row-level security on the new parents (policies apply to every partition through the parent).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['outbox_events','edi_messages','equipment_status_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant()) WITH CHECK (tenant_id = current_tenant())', t);
  END LOOP;
END $$;

-- 5. Planner statistics on the columns the hot queries filter by --------------------------------------
ALTER TABLE units ALTER COLUMN state SET STATISTICS 500;
ALTER TABLE work_instructions ALTER COLUMN status SET STATISTICS 500;
