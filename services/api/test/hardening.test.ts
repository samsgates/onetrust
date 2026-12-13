import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/lib/canonical.js';
import { csvCell, escapeLike } from '../src/lib/csv.js';
import { assertSafeOutboundUrlSync, isPrivateOrReservedIp } from '../src/lib/outbound.js';
import { parseFocusCsv } from '../src/domain/cost/service.js';

describe('outbound SSRF protection', () => {
  it('blocks private IPv4/IPv6, link-local metadata, and localhost', () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('10.20.30.40')).toBe(true);
    expect(isPrivateOrReservedIp('172.16.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.5')).toBe(true);
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);

    expect(() => assertSafeOutboundUrlSync('http://169.254.169.254/latest/meta-data')).toThrow();
    expect(() => assertSafeOutboundUrlSync('https://localhost:8443/hook')).toThrow();
    expect(() => assertSafeOutboundUrlSync('https://user:pass@example.com/hook')).toThrow();
    expect(() => assertSafeOutboundUrlSync('https://service.internal/api')).toThrow();
    expect(() => assertSafeOutboundUrlSync('https://service.internal/api', { allowInternalDomains: true })).not.toThrow();
    expect(assertSafeOutboundUrlSync('https://hooks.slack.com/services/T/B/X').hostname).toBe('hooks.slack.com');
  });
});

describe('CSV and LIKE escaping', () => {
  it('neutralizes spreadsheet formula prefixes and escapes quotes', () => {
    expect(csvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(csvCell('+cmd|"/c calc"!A0')).toBe('"\'+cmd|""/c calc""!A0"');
    expect(csvCell('@HYPERLINK("http://x")')).toBe('"\'@HYPERLINK(""http://x"")"');
    expect(csvCell(' -1+1')).toBe("' -1+1");
    expect(csvCell('normal,text')).toBe('"normal,text"');
    expect(csvCell(42)).toBe('42');
  });

  it('escapes SQL LIKE wildcards and backslashes', () => {
    expect(escapeLike('100%_done\\now')).toBe('100\\%\\_done\\\\now');
  });
});

describe('canonicalJson', () => {
  it('produces identical strings regardless of key order', () => {
    expect(canonicalJson({ b: 2, a: { d: 4, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 4 }, b: 2 }));
  });
});

describe('parseFocusCsv', () => {
  it('parses valid FOCUS CSV rows and rejects missing required columns', () => {
    expect(() => parseFocusCsv('ChargePeriodStart,EffectiveCost\n2026-01-01,10', 'focus')).toThrow(/BilledCost/);
    const csv = [
      'ChargePeriodStart,ChargePeriodEnd,BilledCost,EffectiveCost,BillingCurrency,ProviderName,ServiceName,Tags',
      '2026-01-01,2026-01-02,12.50,12.50,USD,OpenAI,gpt-4.1,"{""agent"":""triage""}"',
    ].join('\n');
    const rows = parseFocusCsv(csv, 'focus');
    expect(rows).toHaveLength(1);
    expect(rows[0].effective_cost).toBe(12.5);
    expect(rows[0].service).toBe('gpt-4.1');
    expect(rows[0].tags).toEqual({ agent: 'triage' });
  });
});
