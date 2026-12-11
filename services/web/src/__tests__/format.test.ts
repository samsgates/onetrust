import { describe, expect, it } from 'vitest';
import { money, ms, pct, platformLabel, titleCase } from '../lib/format';

describe('format', () => {
  it('formats money, including missing values', () => {
    expect(money(null)).toBe('—');
    expect(money(1234, 'USD')).toContain('1,234');
    expect(money(-2500000, 'USD', true)).toMatch(/^−/);
  });
  it('formats percentages and durations', () => {
    expect(pct(0.1234, 1)).toBe('12.3%');
    expect(pct(undefined)).toBe('—');
    expect(ms(850)).toBe('850 ms');
    expect(ms(2300)).toBe('2.3 s');
  });
  it('labels platforms and enum values', () => {
    expect(titleCase('require_approval')).toBe('Require approval');
    expect(platformLabel(null)).toBe('—');
  });
});
