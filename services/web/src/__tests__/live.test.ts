import { describe, expect, it } from 'vitest';
import { bucketByMinute, buildSnapshot, deriveState, parseTs, toEvents, type LiveEvent } from '../lib/live';

const NOW = Date.parse('2026-12-16T10:00:00Z');
const ch = (msAgo: number) => new Date(NOW - msAgo).toISOString().replace('T', ' ').replace('Z', '');
const ev = (over: Partial<LiveEvent>): LiveEvent => ({ id: Math.random().toString(), kind: 'run', ts: NOW - 30_000, agent_id: 'a', agent_name: 'A', outcome: 'ok', title: '', detail: '', latency_ms: null, trace_id: null, ...over });

describe('live monitor', () => {
  it('parses ClickHouse timestamps as UTC', () => {
    expect(parseTs('2026-12-16 10:00:00.000')).toBe(NOW);
    expect(parseTs('2026-12-16T10:00:00Z')).toBe(NOW);
    expect(parseTs('')).toBe(0);
  });

  it('derives the live state from lifecycle and recent events', () => {
    expect(deriveState('Paused', [ev({})], NOW)).toBe('paused');
    expect(deriveState('Active', [ev({ outcome: 'error' })], NOW)).toBe('error');
    expect(deriveState('Active', [ev({ kind: 'decision', outcome: 'deny' })], NOW)).toBe('blocked');
    expect(deriveState('Active', [ev({ kind: 'decision', outcome: 'require_approval', ts: NOW - 4 * 60_000 })], NOW)).toBe('waiting');
    expect(deriveState('Active', [ev({})], NOW)).toBe('working');
    expect(deriveState('Active', [ev({ ts: NOW - 10 * 60_000 })], NOW)).toBe('idle');
    expect(deriveState('Registered', [], NOW)).toBe('offline');
    // An old failure no longer counts as an error.
    expect(deriveState('Active', [ev({ outcome: 'error', ts: NOW - 5 * 60_000 })], NOW)).toBe('idle');
  });

  it('merges runs and decisions newest first', () => {
    const events = toEvents(
      [{ run_id: 'r1', agent_id: 'a', start_ts: ch(60_000), status: 'error', error_type: 'Timeout', duration_ms: 10 }],
      [{ decision_id: 'd1', agent_id: 'a', ts: ch(1000), decision: 'deny', phase: 'tool_call', policy: 'p', rule: 'r', latency_ms: 2 }],
      new Map([['a', 'Agent A']])
    );
    expect(events.map((e) => e.id)).toEqual(['dec:d1', 'run:r1']);
    expect(events[0].title).toBe('Denied tool call');
    expect(events[1].title).toBe('Run failed: Timeout');
    expect(events[1].agent_name).toBe('Agent A');
  });

  it('buckets events by minute', () => {
    const b = bucketByMinute([ev({ ts: NOW + 1000 }), ev({ ts: NOW + 1000, outcome: 'error' }), ev({ kind: 'decision', outcome: 'throttle', ts: NOW - 61_000 })], NOW + 30_000, 5);
    expect(b).toHaveLength(5);
    expect(b[4]).toMatchObject({ ok: 1, errors: 1 });
    expect(b[2]).toMatchObject({ blocked: 1 });
  });

  it('marks only events first seen after the first poll as fresh', () => {
    const seen = new Set<string>();
    const base = { registry: [{ agent_id: 'a', name: 'A', lifecycle_state: 'Active' }, { agent_id: 'b', name: 'B', lifecycle_state: 'Retired' }], telemetryAgents: [], decisions: [], summary: null, guard: null, trend: [], seen };
    const first = buildSnapshot({ ...base, now: NOW, runs: [{ run_id: 'r1', agent_id: 'a', start_ts: ch(10_000), status: 'ok' }] });
    expect(first.fresh).toHaveLength(0);
    expect(first.agents.map((a) => a.agent_id)).toEqual(['a']);
    expect(first.counts.working).toBe(1);
    const second = buildSnapshot({ ...base, now: NOW, runs: [{ run_id: 'r2', agent_id: 'a', start_ts: ch(1000), status: 'ok' }, { run_id: 'r1', agent_id: 'a', start_ts: ch(10_000), status: 'ok' }] });
    expect(second.fresh.map((e) => e.id)).toEqual(['run:r2']);
  });
});
