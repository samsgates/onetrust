import { describe, expect, it } from 'vitest';
import { benefitEntries, costEntries, snapshotOf, prorateMonthly, monthlyBuildCost, reconcileEntries, type KpiInput, type CostInput } from '../src/domain/ledger/engine.js';
import { evaluateTransition, type TransitionFacts } from '../src/domain/registry/lifecycle.js';
import { compileFilter } from '../src/lib/filter.js';
import { chainHash, GENESIS } from '../src/services/audit.js';
import { laneFor, slaDue, nextStage } from '../src/domain/intake/lanes.js';
import { riskScore, tierFor, euAiActClass, classify, signalsFromAnswers, type RiskSignals } from '../src/domain/governance/risk.js';
import { mappingApplies, DEFAULT_MAPPINGS } from '../src/domain/governance/compliance.js';
import { builderToRego } from '../src/domain/governance/builder.js';
import { compareWindows } from '../src/domain/change/actions.js';
import { quadrant } from '../src/domain/portfolio/routes.js';
import { applyMapping } from '../src/domain/integrations/types.js';
import { parseFocusCsv, allocate } from '../src/domain/cost/service.js';
import { signDelivery, nextDelaySeconds } from '../src/worker/webhooks.js';
import { canonicalJson } from '../src/lib/canonical.js';
import { hmacSha256, FieldCipher, Signer } from '../src/lib/crypto.js';

const ref = [{ type: 'business_event', id: 'x' }];

describe('value engine', () => {
  it('reproduces the canonical L1 example to the cent (section 8.3)', () => {
    // One month, aggregated: 6,000 tickets at 9 USD; costs 3,100 + 1,400 + 2,000 + 13,000 + 500 + 4,000.
    const kpi: KpiInput = { kpi_id: 'k', role: 'primary', name: 'L1 resolved', unit: 'tickets', direction: 'increase', unit_value: 9, currency: 'USD', method: 'direct', measured: 6000, source_refs: ref };
    const costs: CostInput[] = [
      { component: 'model', amount: 3100, currency: 'USD', method: 'billing_tag', confidence: 0.95, source_refs: ref },
      { component: 'cloud', amount: 1400, currency: 'USD', method: 'billing_tag', confidence: 0.95, source_refs: ref },
      { component: 'licence', amount: 2000, currency: 'USD', method: 'billing_tag', confidence: 0.95, source_refs: ref },
      { component: 'hitl', amount: 2 * 6500, currency: 'USD', method: 'declared', confidence: 0.5, source_refs: ref },
      { component: 'platform', amount: 500, currency: 'USD', method: 'allocated_share', confidence: 0.9, source_refs: ref },
      { component: 'build', amount: monthlyBuildCost(96000, 24), currency: 'USD', method: 'amortised', confidence: 0.95, source_refs: ref }
    ];
    const entries = [...benefitEntries([kpi]), ...costEntries(costs, ['model', 'cloud', 'licence', 'hitl', 'platform', 'build'])];
    const s = snapshotOf(entries, 45000);
    expect(s.benefit).toBe(54000);
    expect(s.cost_total).toBe(24000);
    expect(s.net_value).toBe(30000);
    for (const e of entries) expect(e.source_refs.length).toBeGreaterThan(0);
  });

  it('prorates monthly amounts so the days sum exactly', () => {
    for (const dim of [28, 29, 30, 31]) {
      let sum = 0;
      for (let d = 1; d <= dim; d++) sum += prorateMonthly(13000, dim, d);
      expect(Math.round(sum * 10000) / 10000).toBe(13000);
    }
  });

  it('excludes cost components not in the contract', () => {
    const e = costEntries([{ component: 'build', amount: 10, currency: 'USD', method: 'x', confidence: 1, source_refs: ref }], ['model']);
    expect(e).toHaveLength(0);
  });

  it('uses baseline and holdout deltas', () => {
    const base: KpiInput = { kpi_id: 'b', role: 'primary', name: 'MTTR', unit: 'hours', direction: 'decrease', unit_value: 50, currency: 'USD', method: 'baseline', measured: 80, baseline: 100, source_refs: ref };
    expect(benefitEntries([base])[0].amount).toBe(1000);
    const hold: KpiInput = { ...base, kpi_id: 'h', direction: 'increase', method: 'holdout', measured: 120, control_scaled: 100 };
    expect(benefitEntries([hold])[0].amount).toBe(1000);
  });

  it('reverses and reposts only changed entries', () => {
    const desired = costEntries([{ component: 'model', amount: 12, currency: 'USD', method: 'm', confidence: 1, source_refs: ref }], ['model']);
    const plan = reconcileEntries([{ entry_id: 'old', entry_type: 'cost', component: 'model', kpi_id: null, amount: 10 }], desired);
    expect(plan.reverse).toEqual(['old']);
    expect(plan.post).toHaveLength(1);
    const same = reconcileEntries([{ entry_id: 'old', entry_type: 'cost', component: 'model', kpi_id: null, amount: 12 }], desired);
    expect(same.reverse).toHaveLength(0);
    expect(same.post).toHaveLength(0);
  });
});

describe('lifecycle guards', () => {
  const facts: TransitionFacts = { ownerAssigned: true, requiredFieldsMissing: [], riskTier: 1, hasApprovedContract: false, policiesBound: true, actorIsApproverOrSecurity: true, rootCauseRecorded: false, identityRevoked: false, ledgerClosed: false, reason: 'x' };
  it('refuses Approved for tier 1 without an approved contract and names it', () => {
    const r = evaluateTransition('Registered', 'approval_granted', facts);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing.join(' ')).toMatch(/contract/);
  });
  it('allows Approved with a contract', () => {
    expect(evaluateTransition('Registered', 'approval_granted', { ...facts, hasApprovedContract: true }).ok).toBe(true);
  });
  it('needs a root cause to resume a tier 1 agent', () => {
    expect(evaluateTransition('Paused', 'resume', facts).ok).toBe(false);
    expect(evaluateTransition('Paused', 'resume', { ...facts, rootCauseRecorded: true }).ok).toBe(true);
  });
  it('rejects transitions that do not exist', () => {
    expect(evaluateTransition('Retired', 'resume', facts).ok).toBe(false);
  });
});

describe('filter language', () => {
  const fields = { state: { column: 'a.lifecycle_state', type: 'text' as const }, tier: { column: 'a.risk_tier', type: 'number' as const } };
  it('compiles with parameters and AND binding tighter than OR', () => {
    const params: unknown[] = [];
    const sql = compileFilter("state eq 'Active' or state eq 'Paused' and tier le 2", fields, params);
    expect(params).toEqual(['Active', 'Paused', 2]);
    expect(sql).toMatch(/OR/);
    expect(sql!.indexOf('AND')).toBeGreaterThan(sql!.indexOf('OR'));
  });
  it('rejects unknown fields', () => {
    expect(() => compileFilter("owner eq 'x'", fields, [])).toThrow();
  });
});

describe('risk and intake', () => {
  const s: RiskSignals = { dataSensitivity: 2, autonomy: 3, externalActions: true, userPopulation: 'external', regulatedDomain: null, prohibitedPractice: null, interactsWithPeople: true, generatesContent: true, region: ['EU'], usStates: [], consequentialDomain: null };
  it('tiers high-autonomy external agents as tier 1 or 2', () => {
    expect(tierFor(s)).toBeLessThanOrEqual(2);
    expect(riskScore(s)).toBeGreaterThan(riskScore({ ...s, autonomy: 0, externalActions: false, dataSensitivity: 0, userPopulation: 'team' }));
  });
  it('classifies Annex III domains as high risk and prohibited practices as prohibited', () => {
    expect(euAiActClass({ ...s, regulatedDomain: 'employment' })).toBe('high');
    expect(euAiActClass({ ...s, prohibitedPractice: 'social_scoring' })).toBe('prohibited');
  });
  it('scopes the Colorado and California packs from the US states and decision domain answers', () => {
    const sig = signalsFromAnswers({ regions: ['US'], us_states: ['California', 'Colorado'], regulated_domain: 'housing', interacts_with_people: true, generates_content: false });
    expect(sig.usStates).toEqual(['CA', 'CO']);
    expect(sig.consequentialDomain).toBe('housing');
    expect(sig.regulatedDomain).toBeNull(); // housing is not an EU AI Act Annex III domain
    const cls = classify(sig);
    expect(cls.consequential_decision).toBe(true);
    expect(cls.us_state_rules.join(' ')).toMatch(/Colorado ADMT/);
    expect(cls.us_state_rules.join(' ')).toMatch(/CCPA ADMT/);
    const agent = { risk_tier: 2, regulatory: cls };
    expect(mappingApplies({ us_states: ['CO'], consequential: true }, agent)).toBe(true);
    expect(mappingApplies({ us_states: ['CA'], domains: ['employment'] }, agent)).toBe(false);
    expect(mappingApplies({ us_states: ['CA'], interacts: true }, agent)).toBe(true);
    expect(mappingApplies({ us_states: ['CA'], generates_content: true }, agent)).toBe(false);
    // Agents assessed before the packs existed have no us_states and are out of scope until reassessed.
    expect(mappingApplies({ us_states: ['CO'] }, { risk_tier: 2, regulatory: { eu_ai_act: 'high' } })).toBe(false);
    expect(mappingApplies({ eu_classes: ['high'] }, { risk_tier: 2, regulatory: { eu_ai_act: 'high' } })).toBe(true);
    expect(DEFAULT_MAPPINGS.filter((m) => m.control_id.startsWith('co_admt.')).length).toBeGreaterThanOrEqual(6);
  });
  it('maps lanes to SLAs of 1, 5 and 15 business days', () => {
    expect(laneFor(4, { ...s, autonomy: 0, externalActions: false, dataSensitivity: 0, userPopulation: 'team' })).toBe('fast');
    const from = new Date('2026-03-02T09:00:00Z'); // Monday
    expect(slaDue('standard', from).toISOString().slice(0, 10)).toBe('2026-03-09');
    expect(nextStage('Approval', 'existing')).toBe('Onboarded');
  });
});

describe('policy builder', () => {
  it('generates Rego with the platform package and decisions set', () => {
    const rego = builderToRego('pii_guard', [{ rule: 'pii', when: { phase: 'model_call', detector: { name: 'pii', gte: 0.5 } }, then: { result: 'redact' } }]);
    expect(rego).toMatch(/package platform\.policies\.pii_guard/);
    expect(rego).toMatch(/decisions contains/);
  });
});

describe('audit chain and crypto', () => {
  it('chains hashes deterministically', () => {
    const a = chainHash(GENESIS, { seq: 1, action: 'x' });
    expect(a).toHaveLength(64);
    expect(chainHash(GENESIS, { action: 'x', seq: 1 })).toBe(a);
    expect(chainHash(a, { seq: 2, action: 'y' })).not.toBe(a);
  });
  it('encrypts fields and signs with Ed25519', () => {
    const c = new FieldCipher(Buffer.alloc(32, 1).toString('base64'));
    expect(c.decrypt(c.encrypt('secret'))).toBe('secret');
    const s = new Signer(undefined, 'k', true);
    const sig = s.sign(canonicalJson({ b: 1, a: [2] }));
    expect(Signer.verify(s.publicKeyPem, canonicalJson({ a: [2], b: 1 }), sig)).toBe(true);
    expect(Signer.verify(s.publicKeyPem, canonicalJson({ a: [3], b: 1 }), sig)).toBe(false);
  });
  it('signs webhooks over timestamp and body', () => {
    expect(signDelivery('k', '1700000000', '{}')).toBe(hmacSha256('k', '1700000000.{}'));
    expect(nextDelaySeconds(1)).toBe(30);
    expect(nextDelaySeconds(20)).toBe(3600);
  });
});

describe('change verification and portfolio', () => {
  it('normalises net value for volume', () => {
    // Same value per ticket, more tickets: no effect, not a false win.
    expect(compareWindows({ value: 1000, volume: 100 }, { value: 2000, volume: 200 }).verdict).toBe('no_effect');
    expect(compareWindows({ value: 1000, volume: 100 }, { value: 1500, volume: 100 }).verdict).toBe('confirmed');
    expect(compareWindows({ value: 1000, volume: 100 }, { value: 800, volume: 100 }).verdict).toBe('regressed');
  });
  it('labels quadrants', () => {
    expect(quadrant(100, 10)).toBe('Scale');
    expect(quadrant(100, 80)).toBe('Govern closely');
    expect(quadrant(-5, 10)).toBe('Fix or retire');
    expect(quadrant(-5, 80)).toBe('Retire candidates');
  });
});

describe('connectors and costs', () => {
  it('applies no-code field mappings', () => {
    const r = applyMapping({ number: 'INC001', resolved_at: '2026-03-01 10:00:00', priority: '1' }, { record_id: 'number', ts: 'resolved_at', event_type: { const: 'resolved' }, 'fields.priority': 'priority' }, { system: 'servicenow', object: 'incident' });
    expect(r).toMatchObject({ record_id: 'INC001', event_type: 'resolved', ts: '2026-03-01T10:00:00.000Z', fields: { priority: '1' } });
  });
  it('parses FOCUS CSV and classifies model costs', () => {
    const csv = 'BilledCost,EffectiveCost,BillingCurrency,ChargePeriodStart,ChargePeriodEnd,ServiceName,ResourceId,Tags\n12.5,12.0,USD,2026-03-01T00:00:00Z,2026-03-02T00:00:00Z,Azure OpenAI,/sub/x,"{""onetrust-agent-id"":""l1""}"\n3,3,USD,2026-03-01T00:00:00Z,2026-03-02T00:00:00Z,Virtual Machines,/sub/y,\n';
    const rows = parseFocusCsv(csv, 'azure');
    expect(rows).toHaveLength(2);
    expect(rows[0].component).toBe('model');
    expect(rows[1].component).toBe('cloud');
    expect(rows[0].tags['onetrust-agent-id']).toBe('l1');
  });
  it('allocates by agent tag first, then rules', async () => {
    const map = new Map([['l1', { agent_id: 'A', bu_id: null }]]);
    const row: any = { source: 's', billed_cost: 1, effective_cost: 1, currency: 'USD', charge_period_start: '', charge_period_end: '', component: 'cloud', tags: { 'onetrust-agent-id': 'l1' } };
    expect((await allocate(null as any, row, [], map)).method).toBe('tag');
    const rule = { rule_id: 'r', match: { resource_prefix: '/sub/y' }, agent_id: 'B', bu_id: null };
    expect((await allocate(null as any, { ...row, tags: {}, resource_id: '/sub/y/vm1' }, [rule], map)).agent_id).toBe('B');
    expect((await allocate(null as any, { ...row, tags: {} }, [rule], map)).method).toBe('unallocated');
  });
  it('rejects non-FOCUS files', () => {
    expect(() => parseFocusCsv('a,b\n1,2\n', 'x')).toThrow(/FOCUS/);
  });
});
