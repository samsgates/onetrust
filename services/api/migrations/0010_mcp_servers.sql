-- MCP servers as first-class governed assets: registry, tool catalogue, intake and approval,
-- lifecycle, discovery of servers agents use without registration, and per-call pricing.
--
-- The gateway path name of a server is its slug (agents call https://<gateway>/mcp/<slug>) and a
-- tool's governed name is "<slug>.<tool>", the name policies, OpenFGA tuples and agent tool lists use.
--
-- Server lifecycle:
--   Discovered -> Intake (submitted) -> Approved | Rejected
--   Approved <-> Restricted (read-only tools only) ; Approved | Restricted <-> Suspended (no calls)
--   any -> Retired
-- The gateway lets calls through only for Approved and Restricted servers, and only to tools
-- whose own status is Approved (or, when the server allows unlisted tools, tools not yet catalogued).

CREATE TABLE mcp_server (
  server_id         uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenant(tenant_id),
  slug              text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  name              text NOT NULL,
  description       text NOT NULL DEFAULT '',
  endpoint_url      text CHECK (endpoint_url IS NULL OR endpoint_url ~ '^https?://'),
  transport         text NOT NULL DEFAULT 'streamable_http' CHECK (transport IN ('streamable_http','sse','stdio')),
  source            text NOT NULL DEFAULT 'internal' CHECK (source IN ('internal','vendor','community')),
  vendor            text,
  owner_id          uuid REFERENCES person(person_id),
  tech_owner_id     uuid REFERENCES person(person_id),
  bu_id             uuid REFERENCES business_unit(bu_id),
  risk_tier         smallint NOT NULL DEFAULT 3 CHECK (risk_tier BETWEEN 1 AND 4),
  status            text NOT NULL DEFAULT 'Discovered'
                    CHECK (status IN ('Discovered','Intake','Approved','Restricted','Suspended','Rejected','Retired')),
  data_classes      text[] NOT NULL DEFAULT '{}',
  auth_mode         text NOT NULL DEFAULT 'gateway_credential' CHECK (auth_mode IN ('none','gateway_credential','passthrough')),
  -- 'deny': tools not in the catalogue are blocked (default). 'allow': they are let through and recorded.
  unlisted_tools    text NOT NULL DEFAULT 'deny' CHECK (unlisted_tools IN ('deny','allow')),
  -- A changed tool definition (name, description, input schema) goes back to Pending for review.
  pin_definitions   boolean NOT NULL DEFAULT true,
  price_per_call    numeric(18,8) NOT NULL DEFAULT 0 CHECK (price_per_call >= 0),
  currency          char(3) NOT NULL DEFAULT 'USD',
  tags              text[] NOT NULL DEFAULT '{}',
  approval_request_id uuid,
  approved_at       timestamptz,
  approved_by       text,
  recertify_due     date,
  first_seen_at     timestamptz,
  last_seen_at      timestamptz,
  created_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  retired_at        timestamptz,
  UNIQUE (tenant_id, slug)
);
CREATE INDEX mcp_server_status ON mcp_server (tenant_id, status);
CREATE INDEX mcp_server_owner ON mcp_server (tenant_id, owner_id);
CREATE TRIGGER mcp_server_touch BEFORE UPDATE ON mcp_server FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE mcp_tool (
  tool_id           uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id         uuid NOT NULL REFERENCES tenant(tenant_id),
  server_id         uuid NOT NULL REFERENCES mcp_server(server_id) ON DELETE CASCADE,
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
  description       text NOT NULL DEFAULT '',
  operation         text NOT NULL DEFAULT 'read' CHECK (operation IN ('read','write')),
  risk              text NOT NULL DEFAULT 'medium' CHECK (risk IN ('low','medium','high','critical')),
  status            text NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','Approved','Blocked')),
  -- Every call is held for a person's approval (gateway require_approval).
  requires_approval boolean NOT NULL DEFAULT false,
  price_per_call    numeric(18,8) CHECK (price_per_call IS NULL OR price_per_call >= 0),
  input_schema      jsonb,
  annotations       jsonb NOT NULL DEFAULT '{}'::jsonb,
  definition_sha256 text,                 -- hash the gateway computed from tools/list, at approval time
  observed_sha256   text,                 -- latest hash the gateway reported
  change_note       text,
  source            text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','tools_list','gateway','telemetry','manifest')),
  first_seen_at     timestamptz,
  last_seen_at      timestamptz,
  decided_by        text,
  decided_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (server_id, name)
);
CREATE INDEX mcp_tool_status ON mcp_tool (tenant_id, server_id, status);
CREATE TRIGGER mcp_tool_touch BEFORE UPDATE ON mcp_tool FOR EACH ROW EXECUTE FUNCTION touch_updated_at();

CREATE TABLE mcp_server_transition (
  transition_id uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  server_id     uuid NOT NULL REFERENCES mcp_server(server_id) ON DELETE CASCADE,
  from_status   text,
  to_status     text NOT NULL,
  event         text NOT NULL,
  actor         text NOT NULL,
  reason        text,
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mcp_server_transition_server ON mcp_server_transition (server_id, at DESC);

-- Discovery: MCP servers (and tools) seen in use but not registered. One row per server key
-- (gateway path name or endpoint host) and source; tools seen on a registered server go straight
-- into mcp_tool as Pending instead.
CREATE TABLE mcp_sighting (
  sighting_id   uuid PRIMARY KEY DEFAULT uuid_generate_v7(),
  tenant_id     uuid NOT NULL REFERENCES tenant(tenant_id),
  server_key    text NOT NULL,
  endpoint      text,
  source        text NOT NULL CHECK (source IN ('gateway','telemetry','agent_declaration','manifest')),
  agent_ids     uuid[] NOT NULL DEFAULT '{}',
  tools         text[] NOT NULL DEFAULT '{}',
  calls         bigint NOT NULL DEFAULT 0,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','registered','ignored')),
  server_id     uuid REFERENCES mcp_server(server_id) ON DELETE SET NULL,
  resolved_by   text,
  resolved_at   timestamptz,
  UNIQUE (tenant_id, server_key, source)
);
CREATE INDEX mcp_sighting_open ON mcp_sighting (tenant_id, status, last_seen_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['mcp_server','mcp_tool','mcp_server_transition','mcp_sighting'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant())', t);
  END LOOP;
END
$$;

-- MCP server intake goes through the generic approval workflow.
ALTER TABLE approval_request DROP CONSTRAINT IF EXISTS approval_request_subject_type_check;
ALTER TABLE approval_request ADD CONSTRAINT approval_request_subject_type_check
  CHECK (subject_type IN ('agent_transition','contract','change_action','intake','gateway_hold','policy_activation','elevation','ledger_correction','mcp_server'));

-- Agent -> MCP server edges in the dependency graph (blast radius of suspending a server).
ALTER TABLE dependency DROP CONSTRAINT IF EXISTS dependency_from_type_check;
ALTER TABLE dependency DROP CONSTRAINT IF EXISTS dependency_to_type_check;
ALTER TABLE dependency ADD CONSTRAINT dependency_from_type_check CHECK (from_type IN ('agent','model','tool','data_source','process','mcp_server'));
ALTER TABLE dependency ADD CONSTRAINT dependency_to_type_check CHECK (to_type IN ('agent','model','tool','data_source','process','mcp_server'));

-- Findings raised by MCP governance: unregistered servers in use and changed tool definitions.
ALTER TABLE finding DROP CONSTRAINT IF EXISTS finding_type_check;
ALTER TABLE finding ADD CONSTRAINT finding_type_check CHECK (type IN ('below_target','over_cap_80','over_cap_100','quality_drift','policy_violation',
  'idle','excess_permissions','orphaned','anomaly','depth_gap','recertification_due','hitl_heavy','prompt_bloat','runaway_loop',
  'guardrail_friction','duplicate','low_value_confidence','incident','connector','shadow_mcp_server','mcp_tool_changed'));
