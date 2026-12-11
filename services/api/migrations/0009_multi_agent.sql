-- Multi-agent systems: orchestrator/member links, delegation limits and per-sub-agent cost.
--
-- An orchestrator (usually category MAS) lists the agents it may delegate work to. A member
-- can serve several orchestrators, and an orchestrator can itself be a member of another one,
-- so the links form a directed graph; the service layer refuses links that would close a cycle.

-- Delegation limits on the delegating agent:
--   {"max_depth": 3, "max_fan_out": 5, "allow_unlisted": false}
-- max_depth counts delegation hops from this agent; max_fan_out counts distinct sub-agents
-- this agent calls within one run (trace); allow_unlisted lets it call agents that are not
-- registered members (the call is still recorded and flagged).
ALTER TABLE agent ADD COLUMN delegation jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE agent_member (
  tenant_id        uuid NOT NULL REFERENCES tenant(tenant_id),
  parent_agent_id  uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  member_agent_id  uuid NOT NULL REFERENCES agent(agent_id) ON DELETE CASCADE,
  role             text NOT NULL DEFAULT 'member' CHECK (role ~ '^[a-z0-9][a-z0-9_ -]{0,59}$'),
  note             text NOT NULL DEFAULT '',
  created_by       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (parent_agent_id, member_agent_id),
  CHECK (parent_agent_id <> member_agent_id)
);
CREATE INDEX agent_member_member ON agent_member (tenant_id, member_agent_id);

ALTER TABLE agent_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_member FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_member USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());

-- Costs an orchestrator's contract carries for work its sub-agents did on its behalf.
-- NULL for the agent's own costs.
ALTER TABLE ledger_entry ADD COLUMN sub_agent_id uuid;
CREATE INDEX ledger_entry_sub_agent ON ledger_entry (tenant_id, sub_agent_id, period_date) WHERE sub_agent_id IS NOT NULL;
