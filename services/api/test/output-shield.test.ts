import { describe, expect, it } from 'vitest';
import { outputShield } from '../src/domain/governance/bundles.js';

describe('output shield setting', () => {
  it('defaults to blocking harmful content and monitoring attack code', () => {
    expect(outputShield(undefined)).toEqual({ harmful: 'enforce', attack_code: 'monitor', fail_mode: 'open', exempt_agents: [] });
  });
  it('keeps valid values and drops invalid ones', () => {
    expect(outputShield({ harmful: 'monitor', attack_code: 'enforce', fail_mode: 'closed', exempt_agents: ['sql-bot', 'a', 'sql-bot', 3] }))
      .toEqual({ harmful: 'monitor', attack_code: 'enforce', fail_mode: 'closed', exempt_agents: ['a', 'sql-bot'] });
    expect(outputShield({ harmful: 'block', attack_code: 'x', fail_mode: 'maybe' }))
      .toEqual({ harmful: 'enforce', attack_code: 'monitor', fail_mode: 'open', exempt_agents: [] });
  });
});
