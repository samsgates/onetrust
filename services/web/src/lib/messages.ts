/**
 * Turns stored span content (content_in / content_out) into chat messages for display.
 *
 * Agents send content in several shapes, depending on the instrumentation:
 * - OpenTelemetry GenAI (current): [{ role, parts: [{ type: 'text', content }, { type: 'tool_call', name, arguments }, ...] }]
 * - OpenAI / legacy GenAI: [{ role, content: string | [{ type: 'text', text }], tool_calls: [{ function: { name, arguments } }] }]
 * - OpenInference input.value / output.value: a plain string, or JSON with `messages`, `input` or `output`
 * - Anything else: shown as text.
 * Content is redacted by ingest before it is stored; this module never fetches anything.
 */

export interface ToolCall { id?: string; name: string; args: string }
export interface ChatMessage { role: string; text: string; toolCalls: ToolCall[]; toolCallId?: string }

const asText = (v: unknown): string => {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v, null, 2);
};

function partsText(parts: unknown[]): { text: string; toolCalls: ToolCall[]; toolCallId?: string } {
  const texts: string[] = [];
  const toolCalls: ToolCall[] = [];
  let toolCallId: string | undefined;
  for (const p of parts) {
    if (typeof p === 'string') { texts.push(p); continue; }
    if (!p || typeof p !== 'object') continue;
    const o = p as Record<string, any>;
    const type = String(o.type ?? 'text');
    if (type === 'tool_call' || type === 'tool_use' || type === 'function_call') {
      toolCalls.push({ id: o.id, name: String(o.name ?? o.function?.name ?? 'tool'), args: asText(o.arguments ?? o.input ?? o.function?.arguments) });
    } else if (type === 'tool_call_response' || type === 'tool_result') {
      toolCallId = o.id ?? o.tool_use_id;
      texts.push(asText(o.response ?? o.result ?? o.content));
    } else {
      texts.push(asText(o.content ?? o.text ?? (type === 'text' ? '' : o)));
    }
  }
  return { text: texts.filter(Boolean).join('\n'), toolCalls, toolCallId };
}

function toMessage(m: unknown, fallbackRole: string): ChatMessage | null {
  if (typeof m === 'string') return { role: fallbackRole, text: m, toolCalls: [] };
  if (!m || typeof m !== 'object') return null;
  const o = m as Record<string, any>;
  // OpenInference flattened message: { message: { role, content } }
  if (o.message && typeof o.message === 'object' && !o.role) return toMessage(o.message, fallbackRole);
  const role = String(o.role ?? fallbackRole);
  if (Array.isArray(o.parts)) return { role, ...partsText(o.parts) };
  const toolCalls: ToolCall[] = Array.isArray(o.tool_calls)
    ? o.tool_calls.map((c: any) => ({ id: c?.id, name: String(c?.function?.name ?? c?.name ?? 'tool'), args: asText(c?.function?.arguments ?? c?.arguments) }))
    : [];
  if (Array.isArray(o.content)) {
    const p = partsText(o.content);
    return { role, text: p.text, toolCalls: [...toolCalls, ...p.toolCalls], toolCallId: o.tool_call_id ?? p.toolCallId };
  }
  const text = asText(o.content ?? o.text ?? o.message ?? (toolCalls.length ? '' : o));
  return { role, text, toolCalls, toolCallId: o.tool_call_id };
}

/** Parse one content field into messages. `side` sets the role used when the content has none. */
export function parseMessages(content: string | null | undefined, side: 'input' | 'output'): ChatMessage[] {
  if (!content) return [];
  const fallbackRole = side === 'input' ? 'user' : 'assistant';
  let v: unknown = content;
  const trimmed = content.trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try { v = JSON.parse(trimmed); } catch { v = content; }
  }
  if (typeof v === 'string') return [{ role: fallbackRole, text: v, toolCalls: [] }];
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, any>;
    if (Array.isArray(o.messages)) v = o.messages;
    else if (Array.isArray(o.choices)) v = o.choices.map((c: any) => c?.message ?? c);
    else if (o.role || o.parts || o.content !== undefined) v = [o];
    else if (o.input !== undefined || o.output !== undefined || o.query !== undefined) v = [{ role: fallbackRole, content: o.input ?? o.output ?? o.query }];
    else return [{ role: fallbackRole, text: JSON.stringify(o, null, 2), toolCalls: [] }];
  }
  if (!Array.isArray(v)) return [];
  return v.map((m) => toMessage(m, fallbackRole)).filter((m): m is ChatMessage => !!m && (m.text !== '' || m.toolCalls.length > 0));
}

/** Short one-line preview of content, for tables. */
export function preview(content: string | null | undefined, side: 'input' | 'output', max = 140): string {
  const msgs = parseMessages(content, side);
  const pick = side === 'input' ? [...msgs].reverse().find((m) => m.role === 'user') ?? msgs.at(-1) : msgs.at(-1);
  const t = (pick?.text || (pick?.toolCalls.length ? `→ ${pick.toolCalls.map((c) => c.name).join(', ')}` : '')).replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export interface RetrievedDocument { id?: string; score?: number; content: string }

/** OpenInference retrieval documents kept in span attributes (retrieval.documents.N.document.*). */
export function retrievalDocuments(attributes: Record<string, string> | null | undefined): RetrievedDocument[] {
  if (!attributes) return [];
  const docs = new Map<number, RetrievedDocument>();
  for (const [k, v] of Object.entries(attributes)) {
    const m = /^retrieval\.documents\.(\d+)\.document\.(content|score|id)$/.exec(k);
    if (!m) continue;
    const i = Number(m[1]);
    const d = docs.get(i) ?? { content: '' };
    if (m[2] === 'content') d.content = v;
    else if (m[2] === 'score') d.score = Number(v);
    else d.id = v;
    docs.set(i, d);
  }
  return [...docs.entries()].sort((a, b) => a[0] - b[0]).map(([, d]) => d);
}
