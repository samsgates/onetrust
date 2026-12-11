/**
 * Tenant provisioning and optional demo data.
 *
 *   SEED_TENANT_SLUG, SEED_TENANT_NAME, SEED_REGION, SEED_CURRENCY
 *   BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_PASSWORD (break-glass admin, at least 14 characters)
 *   SEED_DEMO=true  loads a demo estate (agents, contracts, events, costs) and runs the value engine
 *
 * Idempotent: re-running keeps existing rows.
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getPool, closePool, withTenant, one, many, type Db } from './pool.js';
import { createLocalUser } from '../auth/routes.js';
import { seedMappings } from '../domain/governance/compliance.js';
import { createAgent } from '../domain/registry/service.js';
import { computeContractRange } from '../domain/ledger/service.js';
import { importCostRows } from '../domain/cost/service.js';
import { DEFAULT_QUESTIONNAIRE } from '../domain/intake/templates.js';
import { buildBundle } from '../domain/governance/bundles.js';
import { brand } from '../brand.js';
import { resolveFileVars } from '../config.js';
import { isoDate, monthRange, daysInMonth, eachDay } from '../lib/time.js';

const SYSTEM = { type: 'system' as const, id: 'seed' };

const MODELS = [
  ['openai', 'gpt-4.1', 0.002, 0.008, 'frontier'], ['openai', 'gpt-4.1-mini', 0.0004, 0.0016, 'small'], ['openai', 'gpt-4o', 0.0025, 0.01, 'frontier'],
  ['anthropic', 'claude-sonnet-5-5', 0.003, 0.015, 'frontier'], ['anthropic', 'claude-haiku-5-5', 0.001, 0.005, 'small'],
  ['azure_openai', 'gpt-4.1', 0.002, 0.008, 'frontier'], ['bedrock', 'amazon.nova-pro', 0.0008, 0.0032, 'standard'], ['vertex', 'gemini-2.5-pro', 0.00125, 0.01, 'frontier']
] as const;

async function provisionTenant(): Promise<string> {
  const slug = process.env.SEED_TENANT_SLUG ?? process.env.DEFAULT_TENANT_SLUG ?? 'default';
  const pool = getPool();
  const existing = await pool.query(`SELECT tenant_id FROM tenant WHERE slug = $1`, [slug]);
  if (existing.rows[0]) return existing.rows[0].tenant_id;
  const r = await pool.query(`INSERT INTO tenant (slug, name, region, reporting_currency, settings) VALUES ($1,$2,$3,$4,$5) RETURNING tenant_id`, [
    slug, process.env.SEED_TENANT_NAME ?? 'Default tenant', process.env.SEED_REGION ?? 'eu-west', process.env.SEED_CURRENCY ?? 'USD',
    { default_theme: 'system', audit_retention_years: 7, two_person_policy_enforce: true, bundle_staleness_hours: 24, gateway_hold_timeout_minutes: 15 }]);
  console.log(`created tenant ${slug}`);
  return r.rows[0].tenant_id;
}

async function baseline(db: Db, tenantId: string) {
  await seedMappings(db, tenantId);
  for (const [provider, name, inP, outP, tier] of MODELS) {
    await db.query(`INSERT INTO model (tenant_id, provider, name, input_price_per_1k, output_price_per_1k, tier) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [tenantId, provider, name, inP, outP, tier]);
  }
  await db.query(`INSERT INTO questionnaire (tenant_id, key, version, title, schema) SELECT $1, 'default', 1, 'Agent intake', $2 WHERE NOT EXISTS (SELECT 1 FROM questionnaire WHERE key = 'default')`, [tenantId, DEFAULT_QUESTIONNAIRE]);
  // Reference policies (appendix 16.2, 16.3) as drafts: tenants test, dry-run and activate them.
  const here = dirname(fileURLToPath(import.meta.url));
  const dirs = [process.env.POLICY_REFERENCE_DIR, resolve(here, '../../../../policies/reference'), resolve(here, '../../../../../policies/reference'), '/app/policies/reference'].filter(Boolean) as string[];
  const refs: [key: string, file: string, name: string, phases: string[]][] = [
    ['itsm_high_impact', 'itsm_high_impact', 'High-impact ITSM writes need approval', ['tool_call']],
    ['cost_cap', 'cost_cap', 'Cost cap enforcement', ['model_call']],
    ['pii_redaction', 'pii_redaction', 'PII redaction and secret blocking', ['model_call', 'tool_call', 'output']],
    // Bound by the multi-agent (MAS) intake template.
    ['delegation-tracking', 'delegation_tracking', 'Multi-agent delegation tracking', ['delegate', 'model_call', 'tool_call']]
  ];
  for (const [key, file, name, phases] of refs) {
    if (await one(db, `SELECT 1 FROM policy WHERE key = $1`, [key])) continue;
    let rego = '', tests = '';
    for (const d of dirs) { try { rego = await readFile(`${d}/${file}.rego`, 'utf8'); tests = await readFile(`${d}/${file}_test.rego`, 'utf8'); break; } catch { /* next */ } }
    if (!rego) { console.warn(`reference policy ${key} not found; skipped`); continue; }
    const p = await one(db, `INSERT INTO policy (tenant_id, key, name, description, scope, phases, mode, fail_mode, latest_version, status) VALUES ($1,$2,$3,$4,'{}',$5,'monitor','closed',1,'draft') RETURNING policy_id`,
      [tenantId, key, name, 'Reference policy shipped with the platform', phases]);
    await db.query(`INSERT INTO policy_version (tenant_id, policy_id, version, rego, tests_rego, status, created_by) VALUES ($1,$2,1,$3,$4,'draft','seed')`, [tenantId, p.policy_id, rego, tests]);
  }
}

async function bootstrapAdmin(db: Db, tenantId: string) {
  Object.assign(process.env, resolveFileVars(process.env));
  const email = process.env.BOOTSTRAP_ADMIN_EMAIL;
  const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (!email || !password) { console.log('BOOTSTRAP_ADMIN_EMAIL/PASSWORD not set; no break-glass admin created'); return; }
  if (await one(db, `SELECT 1 FROM app_user WHERE lower(email) = lower($1)`, [email])) return;
  const u = await createLocalUser(db, tenantId, email.toLowerCase(), 'Break-glass administrator', password, ['tenant_admin'], true);
  const person = await one(db, `INSERT INTO person (tenant_id, directory_id, email, display_name) VALUES ($1,$2,$2,'Break-glass administrator') ON CONFLICT (tenant_id, directory_id) DO UPDATE SET email = EXCLUDED.email RETURNING person_id`, [tenantId, email.toLowerCase()]);
  await db.query(`UPDATE app_user SET person_id = $2 WHERE user_id = $1`, [u.user_id, person.person_id]);
  console.log(`created break-glass admin ${email}`);
}

/** Demo estate, including the canonical L1 example (section 8.3) for last month: net value 30,000 USD. */
async function demo(db: Db, tenantId: string) {
  if (await one(db, `SELECT 1 FROM agent WHERE slug = 'l1-support-resolver'`)) { console.log('demo data already present'); return; }
  const bus: Record<string, string> = {};
  for (const [key, name, cc, budget] of [['it', 'IT Service', 'CC-1010', 60000], ['cs', 'Customer Service', 'CC-2020', 45000], ['fin', 'Finance', 'CC-3030', 25000], ['hr', 'People', 'CC-4040', 15000], ['sales', 'Sales', 'CC-5050', 30000]] as const) {
    bus[key] = (await one(db, `INSERT INTO business_unit (tenant_id, key, name, cost_centre, budget_monthly) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, key) DO UPDATE SET name = EXCLUDED.name RETURNING bu_id`, [tenantId, key, name, cc, budget])).bu_id;
  }
  const people: Record<string, string> = {};
  for (const [k, name, email, bu] of [['maya', 'Maya Okafor', 'maya.okafor@example.com', 'it'], ['dev', 'Dev Patel', 'dev.patel@example.com', 'it'], ['lena', 'Lena Fischer', 'lena.fischer@example.com', 'fin'],
    ['sam', 'Sam Rivera', 'sam.rivera@example.com', 'cs'], ['ana', 'Ana Costa', 'ana.costa@example.com', 'hr'], ['jon', 'Jon Berg', 'jon.berg@example.com', 'sales']] as const) {
    people[k] = (await one(db, `INSERT INTO person (tenant_id, directory_id, email, display_name, bu_id) VALUES ($1,$2,$2,$3,$4) ON CONFLICT (tenant_id, directory_id) DO UPDATE SET display_name = EXCLUDED.display_name RETURNING person_id`, [tenantId, email, name, bus[bu]])).person_id;
  }
  const defs = [
    { slug: 'l1-support-resolver', name: 'L1 support resolver', platform: 'servicenow', category: 'TASK', bu: 'it', owner: 'maya', tier: 2, autonomy: 2, depth: 'D3', models: ['gpt-4.1'], tools: ['servicenow.incident.read', 'servicenow.incident.update', 'kb.search'] },
    { slug: 'invoice-matcher', name: 'Invoice matcher', platform: 'copilot_studio', category: 'TASK', bu: 'fin', owner: 'lena', tier: 2, autonomy: 2, depth: 'D2', models: ['gpt-4.1-mini'], tools: ['sap.invoice.read', 'sap.invoice.post'] },
    { slug: 'case-summariser', name: 'Case summariser', platform: 'salesforce', category: 'CONV', bu: 'cs', owner: 'sam', tier: 3, autonomy: 1, depth: 'D2', models: ['claude-sonnet-5-5'], tools: ['salesforce.case.read'] },
    { slug: 'hr-policy-assistant', name: 'HR policy assistant', platform: 'copilot_studio', category: 'CONV', bu: 'hr', owner: 'ana', tier: 3, autonomy: 0, depth: 'D1', models: ['gpt-4o'], tools: ['sharepoint.read'] },
    { slug: 'lead-enricher', name: 'Lead enricher', platform: 'custom', category: 'AUTO', bu: 'sales', owner: 'jon', tier: 3, autonomy: 2, depth: 'D2', models: ['gpt-4.1'], tools: ['crm.lead.update', 'web.search', 'enrichment.api'] },
    { slug: 'access-request-bot', name: 'Access request bot', platform: 'servicenow', category: 'TASK', bu: 'it', owner: 'dev', tier: 1, autonomy: 3, depth: 'D3', models: ['gpt-4.1'], tools: ['entra.group.add', 'servicenow.ritm.update'] }
  ];
  const agents: Record<string, any> = {};
  for (const d of defs) {
    const a = await createAgent(db, tenantId, { slug: d.slug, name: d.name, platform: d.platform, category: d.category as any, bu_id: bus[d.bu], owner_id: people[d.owner], risk_tier: d.tier, autonomy_level: d.autonomy,
      integration_depth: d.depth as any, models: d.models, tools: d.tools, purpose: `${d.name} for ${d.bu.toUpperCase()}`, data_classes: ['internal'], environments: ['production'], fallback_model: 'gpt-4.1-mini',
      timezone: 'Europe/London', approval_channel: 'agent-approvals', policy_keys: ['cost_cap'] }, SYSTEM, 'Registered');
    agents[d.slug] = a;
    await db.query(`UPDATE agent SET lifecycle_state = 'Active', first_run_at = now() - interval '120 days' WHERE agent_id = $1`, [a.agent_id]);
  }
  // A discovered agent waiting for intake.
  await createAgent(db, tenantId, { name: 'Expense triage (found in Agent 365)', platform: 'copilot_studio', category: 'TASK', bu_id: bus.fin, integration_depth: 'D1' }, { type: 'system', id: 'discovery' }, 'Discovered');

  // Canonical L1 example in the previous month.
  const now = new Date();
  const prev = isoDate(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))).slice(0, 7);
  const m = monthRange(prev);
  const l1 = agents['l1-support-resolver'];
  const es = await one(db, `INSERT INTO evidence_source (tenant_id, name, system, object, filter, join_key) VALUES ($1,'servicenow:incident#itsm.l1_resolved_without_reassignment','servicenow','incident','{"event_type":"resolved"}','linked_agent') RETURNING evidence_source_id`, [tenantId]);
  const c = await one(db, `INSERT INTO intent_contract (tenant_id, agent_id, version, status, outcome_statement, baseline_value, baseline_period, target_value, target_net_value_monthly, target_date, cost_cap_monthly, currency,
      attribution_method, hitl, build_cost, build_life_months, owner_id, finance_approver_id, approved_at, created_by)
    VALUES ($1,$2,1,'approved','Resolve L1 incidents without human handling',0,daterange($3::date - 90, $3::date),45000,45000,$4,5000,'USD','direct',$5,96000,24,$6,$7,$3::date - 1,'seed') RETURNING *`,
    [tenantId, l1.agent_id, m.from, isoDate(new Date(now.getTime() + 180 * 86400_000)), { source: 'declared', declared_fte: 2, monthly_cost_per_fte: 6500 }, people.maya, people.lena]);
  const k = await one(db, `INSERT INTO kpi_definition (tenant_id, contract_id, template_id, role, name, unit, direction, evidence_source_id, unit_value, unit_value_currency, attribution_coefficient)
    VALUES ($1,$2,'itsm.l1_resolved_without_reassignment','primary','Incidents resolved without human handling','tickets','increase',$3,9,'USD',1) RETURNING kpi_id`, [tenantId, c.contract_id, es.evidence_source_id]);
  await db.query(`INSERT INTO kpi_definition (tenant_id, contract_id, role, name, unit, direction, guard_max) VALUES ($1,$2,'guard','Reopen rate','percent','decrease',5)`, [tenantId, c.contract_id]);
  await db.query(`UPDATE intent_contract SET primary_kpi_id = $2 WHERE contract_id = $1`, [c.contract_id, k.kpi_id]);
  // 6,000 resolved incidents spread over the month.
  const days = [...eachDay(m.from, m.to)];
  const per = Math.floor(6000 / days.length);
  let n = 0;
  for (const [i, d] of days.entries()) {
    const count = i === days.length - 1 ? 6000 - per * (days.length - 1) : per;
    await db.query(`INSERT INTO business_event (tenant_id, system, object, record_id, event_type, ts, fields, outcome_ref, linked_agent_id, link_method)
      SELECT $1, 'servicenow', 'incident', 'INC' || lpad((($2::int) + g)::text, 7, '0'), 'resolved', $3::date + make_interval(mins => g % 1440), jsonb_build_object('priority', 3 + (g % 2), 'reassignment_count', 0),
        'INC' || lpad((($2::int) + g)::text, 7, '0'), $4, 'explicit' FROM generate_series(1, $5) g`, [tenantId, n, d, l1.agent_id, count]);
    n += count;
  }
  const tag = { [brand.agentTagKey]: l1.agent_id };
  await importCostRows(db, tenantId, [
    { source: 'azure', service: 'Azure OpenAI', usage_type: 'tokens', model: 'gpt-4.1', billed_cost: 3100, effective_cost: 3100, currency: 'USD', charge_period_start: `${m.from}T00:00:00.000Z`, charge_period_end: `${isoDate(new Date(Date.parse(m.to) + 86400_000))}T00:00:00.000Z`, tags: tag, component: 'model' },
    { source: 'azure', service: 'Azure Container Apps', usage_type: 'compute', billed_cost: 1400, effective_cost: 1400, currency: 'USD', charge_period_start: `${m.from}T00:00:00.000Z`, charge_period_end: `${isoDate(new Date(Date.parse(m.to) + 86400_000))}T00:00:00.000Z`, tags: tag, component: 'cloud' },
    { source: 'licence', service: 'ServiceNow Now Assist', usage_type: 'licence share', billed_cost: 2000, effective_cost: 2000, currency: 'USD', charge_period_start: `${m.from}T00:00:00.000Z`, charge_period_end: `${isoDate(new Date(Date.parse(m.to) + 86400_000))}T00:00:00.000Z`, tags: tag, component: 'licence' }
  ], { source: 'seed', format: 'json', createdBy: 'seed' });
  // Platform share of 500 USD per contracted agent.
  await db.query(`UPDATE tenant SET settings = settings || '{"platform_cost_monthly": 500}'::jsonb WHERE tenant_id = $1`, [tenantId]);
  const res = await computeContractRange(db, tenantId, c.contract_id, m.from, m.to);
  const total = Math.round(res.reduce((s, r) => s + r.net_value, 0) * 100) / 100;
  console.log(`L1 example for ${prev}: net value ${total.toFixed(2)} USD (expected 30000.00)`);

  // Wave, findings and a recommendation so every screen has content.
  const w = await one(db, `INSERT INTO wave (tenant_id, name, description, planned_start, intake_due, monitor_start, review_date, status) VALUES ($1,'Wave 1: IT and Finance','First onboarding cohort', current_date - 60, current_date - 30, current_date - 20, current_date + 30, 'live') RETURNING wave_id`, [tenantId]);
  for (const s of ['l1-support-resolver', 'invoice-matcher', 'access-request-bot']) await db.query(`INSERT INTO wave_member (wave_id, agent_id, tenant_id) VALUES ($1,$2,$3)`, [w.wave_id, agents[s].agent_id, tenantId]);
  await db.query(`INSERT INTO finding (tenant_id, agent_id, type, severity, title, detail, dedupe_key) VALUES ($1,$2,'hitl_heavy','medium','L1 support resolver needs more human time than planned','HITL is 13,000 USD a month, the largest cost line.','hitl_heavy:demo')`, [tenantId, l1.agent_id]);
  const { generateRecommendations } = await import('../domain/change/playbooks.js');
  await generateRecommendations(db, tenantId);
}

async function main() {
  const tenantId = await provisionTenant();
  await withTenant(tenantId, async (db) => {
    await baseline(db, tenantId);
    await bootstrapAdmin(db, tenantId);
    if (process.env.SEED_DEMO === 'true') await demo(db, tenantId);
    await buildBundle(db, tenantId);
    const counts = await many(db, `SELECT 'agents' AS t, count(*)::int AS n FROM agent UNION ALL SELECT 'users', count(*)::int FROM app_user`);
    console.log(JSON.stringify({ tenant_id: tenantId, counts }));
  });
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main().then(() => closePool()).catch(async (e) => { console.error(e); await closePool(); process.exit(1); });
}
export { main as seed, demo as seedDemo, baseline as seedBaseline };
