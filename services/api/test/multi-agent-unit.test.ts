import { describe, expect, it } from 'vitest';
import { costEntries, reconcileEntries, type CostInput } from '../src/domain/ledger/engine.js';
import { parseDelegationRules, parseMemberAnswers } from '../src/domain/intake/templates.js';
import { completeness } from '../src/domain/intake/lanes.js';
import { effectiveDelegation, DEFAULT_DELEGATION } from '../src/domain/registry/members.js';
import { builderToRego } from '../src/domain/governance/builder.js';

const ref = [{ type: 'agent_edges_hourly', id: 'x' }];

describe('multi-agent ledger entries', () => {
  it('keeps one cost entry per sub-agent next to the orchestrator’s own model cost', () => {
    const costs: CostInput[] = [
      { component: 'model', amount: 10, currency: 'USD', method: 'metered', confidence: 0.9, source_refs: ref },
      { component: 'model', amount: 4, currency: 'USD', method: 'metered_delegated', confidence: 0.9, source_refs: ref, sub_agent_id: 'sub-a' },
      { component: 'model', amount: 2.5, currency: 'USD', method: 'metered_delegated', confidence: 0.9, source_refs: ref, sub_agent_id: 'sub-b' },
      { component: 'model', amount: 0.5, currency: 'USD', method: 'metered_delegated', confidence: 0.9, source_refs: ref, sub_agent_id: 'sub-a' }
    ];
    const e = costEntries(costs, ['model']);
    expect(e).toHaveLength(3);
    expect(e.find((x) => !x.sub_agent_id)!.amount).toBe(10);
    expect(e.find((x) => x.sub_agent_id === 'sub-a')!.amount).toBe(4.5);
    expect(e.find((x) => x.sub_agent_id === 'sub-b')!.amount).toBe(2.5);
    expect(e.reduce((s, x) => s + x.amount, 0)).toBe(17);
  });

  it('reconciles sub-agent entries separately', () => {
    const desired = costEntries([
      { component: 'model', amount: 10, currency: 'USD', method: 'metered', confidence: 0.9, source_refs: ref },
      { component: 'model', amount: 3, currency: 'USD', method: 'metered_delegated', confidence: 0.9, source_refs: ref, sub_agent_id: 'sub-a' }
    ], ['model']);
    const active = [
      { entry_id: 'own', entry_type: 'cost', component: 'model', kpi_id: null, amount: 10, sub_agent_id: null },
      { entry_id: 'a', entry_type: 'cost', component: 'model', kpi_id: null, amount: 2, sub_agent_id: 'sub-a' },
      { entry_id: 'b', entry_type: 'cost', component: 'model', kpi_id: null, amount: 1, sub_agent_id: 'sub-b' }
    ];
    const plan = reconcileEntries(active, desired);
    expect(plan.reverse.sort()).toEqual(['a', 'b']);
    expect(plan.post).toHaveLength(1);
    expect(plan.post[0].sub_agent_id).toBe('sub-a');
  });
});

describe('multi-agent intake answers', () => {
  it('parses member agents from objects, names and text', () => {
    expect(parseMemberAnswers('Researcher, Writer\nReviewer').members.map((m) => m.name)).toEqual(['Researcher', 'Writer', 'Reviewer']);
    const r = parseMemberAnswers([{ name: 'Planner', category: 'AUTO', autonomy_level: 2, role: 'planner' }, { agent_id: 'kb-search' }, 'Writer']);
    expect(r.errors).toEqual([]);
    expect(r.members).toEqual([{ name: 'Planner', category: 'AUTO', autonomy_level: 2, role: 'planner' }, { agent_id: 'kb-search' }, { name: 'Writer' }]);
    expect(parseMemberAnswers([{ purpose: 'no name' }, { name: 'X', category: 'NOPE' }]).errors).toHaveLength(2);
    expect(parseMemberAnswers([]).members).toEqual([]);
  });

  it('reads delegation limits from objects and plain text', () => {
    expect(parseDelegationRules({ max_depth: 2, max_fan_out: 4, allow_unlisted: false })).toEqual({ max_depth: 2, max_fan_out: 4, allow_unlisted: false });
    expect(parseDelegationRules('Max depth 2 and fan-out of 6 workers')).toEqual({ max_depth: 2, max_fan_out: 6 });
    expect(parseDelegationRules('free text with no limits')).toBeNull();
    expect(parseDelegationRules({ max_depth: 99 })).toBeNull();
  });

  it('treats an empty or invalid member list as incomplete', () => {
    const base = { description: 'x', owner_id: 'o', answers: { user_population: 'team', autonomy_level: 2, tools: [], data_classes: ['internal'], regions: ['EU'] }, confirmed_classification: {} };
    const q = { contractReady: true, templateQuestions: ['member_agents'] };
    const done = (answers: any) => completeness({ ...base, answers: { ...base.answers, ...answers } }, null, q).items.find((i) => i.key === 'q:member_agents')!.done;
    expect(done({ member_agents: [] })).toBe(false);
    expect(done({ member_agents: [{ purpose: 'missing name' }] })).toBe(false);
    expect(done({ member_agents: ['Researcher'] })).toBe(true);
  });
});

describe('delegation limits', () => {
  it('fills platform defaults', () => {
    expect(effectiveDelegation({})).toEqual(DEFAULT_DELEGATION);
    expect(effectiveDelegation({ max_depth: 1 })).toEqual({ ...DEFAULT_DELEGATION, max_depth: 1 });
    expect(effectiveDelegation(null)).toEqual(DEFAULT_DELEGATION);
  });

  it('builds delegation conditions in the no-code builder', () => {
    const rego = builderToRego('deep-delegation', [{ rule: 'deep', when: { phase: 'delegate', delegation_depth_gte: 2 }, then: { result: 'require_approval' } },
      { rule: 'unlisted', when: { undeclared_delegation: true }, then: { result: 'deny' } }]);
    expect(rego).toContain('input.phase == "delegate"');
    expect(rego).toContain('input.delegation.depth >= 2');
    expect(rego).toContain('input.delegation.declared == false');
  });
});
