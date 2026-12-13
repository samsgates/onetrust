import { atomicWriteSecret, type Api } from './client.js';

/**
 * One-step connect: register (or find) the agent, issue its gateway key, and write everything
 * the agent needs to run governed: gateway base URLs for OpenAI- and Anthropic-style SDKs,
 * the SDK variables, and the OpenTelemetry exporter settings. Optionally checks that the
 * gateway already accepts the new key.
 */
export interface ConnectOptions {
  agent?: string;                // id or slug of a registered agent
  manifest?: Record<string, unknown>; // parsed agent manifest: register it when no agent with that name exists
  gatewayUrl?: string;
  otlpUrl?: string;
  mode?: 'env' | 'sidecar';      // env: agent uses base URLs and its key; sidecar: key goes to the sidecar only
  format?: 'env' | 'json' | 'k8s';
  secretName?: string;
  namespace?: string;
  check?: boolean;
  waitSeconds?: number;
}

export interface ConnectResult {
  agent: { agent_id: string; slug: string; name: string; lifecycle_state: string };
  keyPrefix: string;
  expiresAt?: string;
  env: Record<string, string>;
  sidecarEnv?: Record<string, string>;
  output: string;
  check?: { ok: boolean; detail: string };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DNS_1123 = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export function dotenv(env: Record<string, string>): string {
  return Object.entries(env).map(([k, v]) => {
    const needsQuote = /[\s#"'$`\\;&|<>()*?!\n\r]/.test(v);
    const val = needsQuote ? JSON.stringify(v).replace(/[$`]/g, '\\$&') : v;
    return `${k}=${val}`;
  }).join('\n') + '\n';
}

function yamlString(v: string): string { return JSON.stringify(v); }

export function k8sSecret(name: string, namespace: string | undefined, data: Record<string, string>, labels: Record<string, string>): string {
  if (!DNS_1123.test(name) || name.length > 253) throw new Error(`Invalid Kubernetes secret name "${name}" (must be lowercase DNS-1123 subdomain)`);
  if (namespace !== undefined && (!DNS_LABEL.test(namespace) || namespace.length > 63)) throw new Error(`Invalid Kubernetes namespace "${namespace}"`);
  const lines = ['apiVersion: v1', 'kind: Secret', 'metadata:', `  name: ${name}`];
  if (namespace) lines.push(`  namespace: ${namespace}`);
  lines.push('  labels:', ...Object.entries(labels).map(([k, v]) => `    ${k}: ${yamlString(v)}`), 'type: Opaque', 'stringData:');
  for (const [k, v] of Object.entries(data)) lines.push(`  ${k}: ${yamlString(v)}`);
  return lines.join('\n') + '\n';
}

async function findOrCreate(api: Api, o: ConnectOptions): Promise<any> {
  if (o.agent) return api.get(`/v1/agents/${encodeURIComponent(o.agent)}`);
  const m = o.manifest!;
  if (typeof m.slug === 'string' && m.slug.trim()) {
    const bySlug = await api.get(`/v1/agents/${encodeURIComponent(m.slug.trim())}`).catch((e: Error) => {
      if (/^404\b/.test(e.message)) return null;
      throw e;
    });
    if (bySlug) return bySlug;
  }
  const name = String(m.name ?? '');
  const found = (await api.get(`/v1/agents?limit=50&q=${encodeURIComponent(name)}`)).items?.find((a: any) => a.name === name);
  if (found) return api.get(`/v1/agents/${encodeURIComponent(found.agent_id)}`);
  return api.post('/v1/agents', m);
}

export async function connect(api: Api, o: ConnectOptions, f: typeof fetch = fetch, brandSlug = 'onetrust'): Promise<ConnectResult> {
  if (!o.agent && !o.manifest) throw new Error('Name an agent (id or slug) or pass -f agent.yaml');
  const info = await api.get('/v1/connect-info').catch((e: Error) => {
    if (/^404\b/.test(e.message)) return {} as any;
    throw e;
  });
  const gateway = (o.gatewayUrl ?? process.env.CT_GATEWAY_URL ?? info.gateway_url ?? '').replace(/\/+$/, '');
  const otlp = (o.otlpUrl ?? process.env.CT_OTLP_URL ?? info.otlp_url ?? '').replace(/\/+$/, '');
  if (!gateway) throw new Error('Gateway URL unknown: pass --gateway-url, set CT_GATEWAY_URL, or set GATEWAY_PUBLIC_URL on the API');
  const agent = await findOrCreate(api, o);
  const key = await api.post(`/v1/agents/${encodeURIComponent(agent.agent_id)}/keys`, {});
  const ak: string = key.api_key;
  const slug = info.brand_slug ?? brandSlug;
  const outcomeRefAttr = info.outcome_ref_attribute ?? `${slug}.outcome.ref`;
  const attrs = `service.name=${agent.slug},${info.agent_id_attribute ?? `${slug}.agent.id`}=${agent.agent_id}`;
  const brandEnv: Record<string, string> = {
    CT_BRAND_SLUG: slug,
    CT_OUTCOME_REF_ATTRIBUTE: outcomeRefAttr,
  };
  const otel: Record<string, string> = otlp ? {
    OTEL_EXPORTER_OTLP_ENDPOINT: otlp,
    OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_EXPORTER_OTLP_HEADERS: `x-agent-key=${ak}`,
    OTEL_RESOURCE_ATTRIBUTES: attrs
  } : {};
  const mode = o.mode ?? 'env';
  let env: Record<string, string>;
  let sidecarEnv: Record<string, string> | undefined;
  if (mode === 'sidecar') {
    // The agent container gets no key; the sidecar holds it.
    env = {
      HTTPS_PROXY: 'http://127.0.0.1:15001', NO_PROXY: 'localhost,127.0.0.1,.svc,.cluster.local',
      OPENAI_API_KEY: 'sk-placeholder-sidecar', ANTHROPIC_API_KEY: 'sk-placeholder-sidecar',
      ...brandEnv,
      ...(otlp ? { OTEL_EXPORTER_OTLP_ENDPOINT: otlp, OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf', OTEL_RESOURCE_ATTRIBUTES: attrs } : {})
    };
    sidecarEnv = { CT_GATEWAY_URL: gateway, CT_AGENT_KEY: ak };
  } else {
    env = {
      CT_GATEWAY_URL: gateway, CT_AGENT_KEY: ak, CT_AGENT_ID: agent.agent_id,
      ...brandEnv,
      // Provider SDKs: the gateway accepts the ak_ key as the API key and injects the real one.
      OPENAI_BASE_URL: `${gateway}/v1`, OPENAI_API_KEY: ak,
      ANTHROPIC_BASE_URL: gateway, ANTHROPIC_API_KEY: ak,
      ...otel
    };
  }
  const format = o.format ?? 'env';
  let output: string;
  const labels = { [`${slug}.io/agent-id`]: agent.agent_id, [`${slug}.io/key-prefix`]: key.prefix };
  if (format === 'json') output = JSON.stringify({ agent: { agent_id: agent.agent_id, slug: agent.slug }, env, sidecar_env: sidecarEnv, expires_at: key.expires_at }, null, 2) + '\n';
  else if (format === 'k8s') {
    const name = o.secretName ?? `${agent.slug}-gateway-key`;
    output = mode === 'sidecar' ? k8sSecret(name, o.namespace, { 'agent-key': ak }, labels) : k8sSecret(name, o.namespace, env, labels);
  } else {
    const sidecarComment = sidecarEnv
      ? `# Sidecar container only:\n${dotenv(sidecarEnv).trimEnd().split('\n').map((l) => `# ${l}`).join('\n')}\n`
      : '';
    output = dotenv(env) + sidecarComment;
  }

  const result: ConnectResult = { agent: { agent_id: agent.agent_id, slug: agent.slug, name: agent.name, lifecycle_state: agent.lifecycle_state },
    keyPrefix: key.prefix, expiresAt: key.expires_at, env, sidecarEnv, output };
  if (o.check) result.check = await checkGateway(gateway, ak, f, o.waitSeconds ?? 30);
  return result;
}

/** Ask the gateway for a decision with the new key until it is accepted (the signed bundle carrying it must reach the gateway first). */
export async function checkGateway(gateway: string, key: string, f: typeof fetch, waitSeconds: number): Promise<{ ok: boolean; detail: string }> {
  if (!Number.isFinite(waitSeconds) || waitSeconds < 0) throw new Error('--wait must be a non-negative number');
  const deadline = performance.now() + waitSeconds * 1000;
  let last = '';
  for (;;) {
    const remaining = Math.max(1000, Math.ceil(deadline - performance.now()));
    try {
      const r = await f(`${gateway}/v1/decide`, {
        method: 'POST',
        headers: { 'x-agent-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ phase: 'model_call', content: [] }),
        signal: AbortSignal.timeout(Math.min(5000, remaining)),
      });
      if (r.ok) {
        const d: any = await r.json();
        return { ok: true, detail: `gateway accepted the key (decision ${d.decision}, bundle revision ${d.bundle_revision})` };
      }
      await r.body?.cancel();
      last = `gateway answered ${r.status}`;
      if (r.status !== 401) return { ok: false, detail: last };
    } catch (e) {
      last = `gateway unreachable: ${(e as Error).message}`;
    }
    const left = deadline - performance.now();
    if (left <= 0) return { ok: false, detail: `${last}; the key is issued but the gateway has not loaded it yet` };
    await sleep(Math.min(3000, Math.max(0, left)));
  }
}

export function writeSecretFile(path: string, text: string): void {
  atomicWriteSecret(path, text);
}
