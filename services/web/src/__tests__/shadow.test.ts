import { describe, expect, it } from 'vitest';
import { findingUses, findingWhere, groupSignals, maskedKey } from '../lib/shadow';

describe('shadow AI helpers', () => {
  it('describes where a finding is and what it uses', () => {
    expect(findingWhere({ platform: 'github', payload: { shadow: { kind: 'repository' } } })).toBe('Code repository · GitHub');
    expect(findingWhere({ platform: 'aws', payload: { shadow: { kind: 'ai_key' } } })).toBe('Stored AI key · AWS');
    expect(findingUses({ frameworks: ['LangGraph'], providers: ['Anthropic', 'OpenAI'], mcp: true })).toBe('LangGraph on Anthropic, OpenAI · MCP');
    expect(findingUses({ frameworks: [], providers: ['OpenAI'] })).toBe('OpenAI');
    expect(findingUses(undefined)).toBe('—');
  });
  it('masks keys and groups signals', () => {
    expect(maskedKey({ last4: 'a1B2' })).toBe('••••a1B2');
    const g = groupSignals([{ kind: 'model_sdk', value: 'openai', location: 'package.json' }, { kind: 'model_sdk', value: 'anthropic', location: 'package.json' }, { kind: 'model_name', value: 'gpt-4.1', location: 'a.py' }]);
    expect(g.map((x) => [x.group, x.items.length])).toEqual([['Model SDKs', 2], ['Models', 1]]);
  });
});
