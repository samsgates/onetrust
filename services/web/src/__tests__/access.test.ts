import { describe, expect, it } from 'vitest';
import { emptyRuleForm, fromRule, identitySentence, toRulePayload } from '../lib/access';

describe('access rule form', () => {
  it('sends only the conditions that are turned on', () => {
    const f = emptyRuleForm();
    f.name = '  Corporate network only ';
    f.networks = { on: true, mode: 'not_in', cidrs: '10.0.0.0/8\n203.0.113.7, 2001:db8::/32' };
    f.credential_age = '60';
    expect(toRulePayload(f)).toEqual({
      name: 'Corporate network only', description: '', state: 'report_only', priority: 100, grant_control: 'block',
      assignments: { include: { all: true }, exclude: {} },
      conditions: { networks: { mode: 'not_in', cidrs: ['10.0.0.0/8', '203.0.113.7', '2001:db8::/32'] }, credential_age_days: { over: 60 } }
    });
  });

  it('round-trips a rule from the API', () => {
    const rule = {
      name: 'Tier 1 in hours', description: 'd', state: 'on', priority: 5, grant_control: 'require_approval',
      assignments: { include: { risk_tiers: [1], platforms: ['servicenow'] }, exclude: { agent_ids: ['a1'] } },
      conditions: { schedule: { mode: 'not_in', days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00', timezone: 'Europe/London' }, environments: { mode: 'in', values: ['dev', 'test'] }, operations: ['write'], risk: { min_level: 'medium' }, delegated: false }
    };
    const back = toRulePayload(fromRule(rule));
    expect(back).toEqual({ ...rule });
  });

  it('describes identity status in plain words', () => {
    expect(identitySentence('disabled', 'investigating')).toMatch(/^Disabled \(investigating\)\. Every gateway refuses/);
    expect(identitySentence('revoked')).toMatch(/cannot be enabled again/);
  });
});
