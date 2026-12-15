import type { Db } from '../../db/pool.js';
import { one } from '../../db/pool.js';
import { FieldCipher } from '../../lib/crypto.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { assertSafeOutboundUrl } from '../../lib/outbound.js';
import { resolveModelBaseUrl } from '../admin/tenant-config.js';

export interface JudgeCall { system: string; user: string; model: string; keyId: string }
export interface JudgeReply { text: string; tokens: number }
export type JudgeFn = (db: Db, tenantId: string, call: JudgeCall) => Promise<JudgeReply>;

/**
 * Calls a judge model with one of the tenant's own model API keys (Admin, Model API keys).
 * OpenAI-compatible and Anthropic styles are supported; Bedrock and Vertex keys are refused.
 * Temperature 0 and a small output budget keep grading cheap and repeatable.
 */
const callJudge: JudgeFn = async (db, tenantId, call) => {
  const k = await one(db, `SELECT * FROM tenant_provider_key WHERE key_id = $1 AND enabled`, [call.keyId]);
  if (!k) throw notFound('Enabled model API key for the judge');
  if (k.style !== 'openai' && k.style !== 'anthropic') throw badRequest('Judges support OpenAI-compatible and Anthropic keys');
  if (k.provider === 'azure_openai') throw badRequest('Use an OpenAI-compatible base URL for Azure OpenAI judges');
  const base = resolveModelBaseUrl(k.provider, k.style, k.base_url, k.region);
  if (!base) throw badRequest('The judge key has no base URL');
  const apiKey = FieldCipher.fromConfig().decrypt(k.api_key_enc, `provider_key:${tenantId}:${k.upstream_name}`);
  const authHeader: Record<string, string> = k.auth_header === 'authorization' ? { authorization: `Bearer ${apiKey}` } : { [k.auth_header]: apiKey };
  if (k.style === 'anthropic') {
    const url = await assertSafeOutboundUrl(`${base}/v1/messages`, { resolveDns: true });
    const res = await fetch(url, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(60_000),
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...(k.auth_header === 'authorization' ? authHeader : { 'x-api-key': apiKey }) },
      body: JSON.stringify({ model: call.model, max_tokens: 400, temperature: 0, system: call.system, messages: [{ role: 'user', content: call.user }] })
    });
    if (!res.ok) throw new Error(`Judge model returned HTTP ${res.status}`);
    const j: any = await res.json();
    const text = (j.content ?? []).filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('');
    return { text, tokens: Number(j.usage?.input_tokens ?? 0) + Number(j.usage?.output_tokens ?? 0) };
  }
  const path = /\/v\d+(?:beta)?(?:\/openai)?$/.test(base) ? '/chat/completions' : '/v1/chat/completions';
  const url = await assertSafeOutboundUrl(`${base}${path}`, { resolveDns: true });
  const res = await fetch(url, {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(60_000),
    headers: { 'content-type': 'application/json', ...authHeader },
    body: JSON.stringify({ model: call.model, max_tokens: 400, temperature: 0, messages: [{ role: 'system', content: call.system }, { role: 'user', content: call.user }] })
  });
  if (!res.ok) throw new Error(`Judge model returned HTTP ${res.status}`);
  const j: any = await res.json();
  return { text: String(j.choices?.[0]?.message?.content ?? ''), tokens: Number(j.usage?.total_tokens ?? 0) };
};

let judge: JudgeFn = callJudge;
export const runJudge: JudgeFn = (db, t, c) => judge(db, t, c);
export const setJudgeForTests = (fn: JudgeFn | null) => { judge = fn ?? callJudge; };
