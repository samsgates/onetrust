import { describe, expect, it } from 'vitest';
import { parseMessages, preview, retrievalDocuments } from '../lib/messages';

describe('parseMessages', () => {
  it('reads OpenTelemetry GenAI parts, including tool calls and responses', () => {
    const m = parseMessages(JSON.stringify([
      { role: 'system', parts: [{ type: 'text', content: 'You are a helpdesk agent.' }] },
      { role: 'user', parts: [{ type: 'text', content: 'Reset my password' }] },
      { role: 'assistant', parts: [{ type: 'tool_call', id: 'c1', name: 'reset_password', arguments: { user: 'jane' } }] },
      { role: 'tool', parts: [{ type: 'tool_call_response', id: 'c1', response: 'done' }] }
    ]), 'input');
    expect(m.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(m[2].toolCalls[0]).toMatchObject({ name: 'reset_password' });
    expect(m[2].toolCalls[0].args).toContain('jane');
    expect(m[3]).toMatchObject({ text: 'done', toolCallId: 'c1' });
  });

  it('reads OpenAI-style messages with content arrays and tool_calls', () => {
    const m = parseMessages(JSON.stringify([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', content: null, tool_calls: [{ id: 'x', function: { name: 'kb.search', arguments: '{"q":"vpn"}' } }] }]), 'input');
    expect(m[0].text).toBe('hi');
    expect(m[1].toolCalls).toEqual([{ id: 'x', name: 'kb.search', args: '{"q":"vpn"}' }]);
  });

  it('falls back to plain text and OpenInference wrappers', () => {
    expect(parseMessages('What is my VPN status?', 'input')).toEqual([{ role: 'user', text: 'What is my VPN status?', toolCalls: [] }]);
    expect(parseMessages('{"messages":[{"role":"user","content":"a"}]}', 'input')[0].text).toBe('a');
    expect(parseMessages('{"output":"b"}', 'output')[0]).toMatchObject({ role: 'assistant', text: 'b' });
    expect(parseMessages('[not json', 'output')[0].text).toBe('[not json');
    expect(parseMessages('', 'input')).toEqual([]);
  });

  it('previews the last user message of an input', () => {
    const c = JSON.stringify([{ role: 'system', content: 'sys' }, { role: 'user', content: 'first' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'second   question' }]);
    expect(preview(c, 'input')).toBe('second question');
    expect(preview('x'.repeat(300), 'output', 10)).toHaveLength(10);
  });
});

describe('retrievalDocuments', () => {
  it('collects OpenInference documents in order', () => {
    const d = retrievalDocuments({ 'retrieval.documents.1.document.content': 'B', 'retrieval.documents.0.document.content': 'A', 'retrieval.documents.0.document.score': '0.9', 'retrieval.documents.0.document.id': 'kb-1', other: 'x' });
    expect(d).toEqual([{ content: 'A', score: 0.9, id: 'kb-1' }, { content: 'B' }]);
  });
});
