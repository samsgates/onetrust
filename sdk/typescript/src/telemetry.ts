import type { Span } from '@opentelemetry/api';

const env = (k: string) => {
  const v = typeof process !== 'undefined' ? process.env[k]?.trim() : undefined;
  return v ? v : undefined;
};
const slug = env('CT_BRAND_SLUG') ?? 'onetrust';
export const AGENT_ID_ATTR = `${slug}.agent.id`;
export const PARENT_AGENT_ATTR = `${slug}.agent.parent.id`;
export const OUTCOME_REF_ATTR = env('CT_OUTCOME_REF_ATTRIBUTE') ?? `${slug}.outcome.ref`;

async function api() { return import('@opentelemetry/api'); }

/**
 * Span for one agent run, following the GenAI semantic conventions. Nest runs for the
 * sub-agents of a multi-agent system (pass `parentAgentId`): spans below a sub-agent's span
 * are attributed to that sub-agent, so its tokens and cost are reported separately.
 */
export async function agentRun<T>(name: string, agentId: string, fn: (span: Span) => Promise<T>, o: { outcomeRef?: string; parentAgentId?: string } = {}): Promise<T> {
  const { trace, SpanStatusCode } = await api();
  return trace.getTracer('controltower').startActiveSpan(`invoke_agent ${name}`, async (span) => {
    span.setAttributes({ 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': name, 'gen_ai.agent.id': agentId, [AGENT_ID_ATTR]: agentId });
    if (o.parentAgentId) span.setAttribute(PARENT_AGENT_ATTR, o.parentAgentId);
    if (o.outcomeRef) span.setAttribute(OUTCOME_REF_ATTR, o.outcomeRef);
    try { return await fn(span); } catch (e) {
      span.recordException(e as Error);
      span.setStatus({ code: SpanStatusCode.ERROR, message: e instanceof Error ? e.message : String(e) });
      throw e;
    } finally { span.end(); }
  });
}

/** Tag the active span with the business record the run produced. */
export async function setOutcome(ref: string): Promise<void> {
  const { trace } = await api();
  trace.getActiveSpan()?.setAttribute(OUTCOME_REF_ATTR, ref);
}
