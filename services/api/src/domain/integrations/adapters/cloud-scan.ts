import { SignJWT, importPKCS8 } from 'jose';
import type { Adapter, AdapterContext, DiscoveredAgent } from '../types.js';
import { clientCredentialsToken, ConnectorHttpError } from '../http.js';
import { signAws, type AwsCredentials } from '../aws-sigv4.js';
import { brand } from '../../../brand.js';
import { aiKeyProvider, scanSettings, type ShadowEvidence, type ShadowSignal } from '../../discovery/shadow/detectors.js';
import { shadowFinding } from '../../discovery/shadow/finding.js';

/**
 * Shadow AI in cloud accounts (FR-DSC-06): functions and services whose settings hold AI keys or
 * point at model endpoints, model endpoints and AI accounts nobody registered, and AI keys kept in
 * secret stores. Read-only; secret values are never read from secret stores (names only), and keys
 * found in plain settings are fingerprinted and never stored.
 *
 * Agent platforms in the same clouds (Bedrock Agents, Vertex Agent Builder, Foundry agents) have their
 * own connectors; this scanner looks for AI use outside them.
 */

const MAX_PAGES = 200;
const list = (v: unknown, def: string[] = []) => {
  const xs = (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  return xs.length ? xs : def;
};
const resourceSignal = (value: string, provider: string, location: string): ShadowSignal => ({ kind: 'ai_resource', value, provider, location });
const tagged = (tags: Record<string, unknown> | undefined | null) => {
  const v = tags?.[brand.agentTagKey] ?? tags?.[brand.agentTagKey.replace(/-/g, '_')];
  return typeof v === 'string' && v ? v : undefined;
};
function push(out: DiscoveredAgent[], f: DiscoveredAgent | null) { if (f) out.push(f); }
/** Missing permission for one service in one region should not hide what the others found. */
async function tolerant<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try { return await fn(); } catch (e) {
    if (e instanceof ConnectorHttpError && (e.status === 403 || e.status === 404 || e.status === 400)) return fallback;
    throw e;
  }
}
function keyFinding(platform: string, id: string, name: string, location: string, provider: string, evidence: Partial<ShadowEvidence> = {}, extra: { environment?: string; creator?: string; url?: string } = {}) {
  return shadowFinding({
    platform, id, name, source: 'cloud', kind: 'ai_key', location, ...extra,
    evidence: { signals: [resourceSignal('stored AI key', provider, location), ...(evidence.signals ?? [])], secrets: [], explicit_agent_id: evidence.explicit_agent_id }
  });
}

// --- AWS ------------------------------------------------------------------------------------------

async function awsCreds(ctx: AdapterContext): Promise<AwsCredentials> {
  const c = await ctx.credential();
  if (!c.access_key_id || !c.secret_access_key) throw new Error('The credential needs access_key_id and secret_access_key');
  return { accessKeyId: c.access_key_id, secretAccessKey: c.secret_access_key, sessionToken: c.session_token || undefined };
}
function region(r: string) {
  if (!/^[a-z]{2}(-gov)?-[a-z]+-\d$/.test(r)) throw new Error(`Invalid AWS region ${r}`);
  return r;
}
async function awsJson(ctx: AdapterContext, creds: AwsCredentials, r: string, service: string, host: string, target: string, body: Record<string, unknown>) {
  const url = `https://${host}/`;
  const payload = JSON.stringify(body);
  const headers = signAws({ method: 'POST', url, region: r, service, credentials: creds, body: payload, headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': target } });
  return ctx.http.json(url, { method: 'POST', headers, body: payload });
}
async function awsGet(ctx: AdapterContext, creds: AwsCredentials, r: string, service: string, url: string) {
  return ctx.http.json(url, { headers: signAws({ method: 'GET', url, region: r, service, credentials: creds }) });
}

export const awsScan: Adapter = {
  kind: 'aws_scan', title: 'AWS account scan for shadow AI', vendor: 'Amazon Web Services', category: 'cloud', maturity: 'preview', functions: ['discover'],
  scopes: { read: ['lambda:ListFunctions', 'sagemaker:ListEndpoints', 'secretsmanager:ListSecrets', 'sts:GetCallerIdentity'], act: [] },
  configFields: [
    { key: 'regions', label: 'Regions (comma separated)', required: true, example: 'us-east-1,eu-west-1' },
    { key: 'account_label', label: 'Account name shown on findings', required: false, example: 'prod-payments' }
  ],
  async test(ctx) {
    const creds = await awsCreds(ctx);
    const url = 'https://sts.amazonaws.com/?Action=GetCallerIdentity&Version=2011-06-15';
    const text = await ctx.http.text(url, { headers: { ...signAws({ method: 'GET', url, region: 'us-east-1', service: 'sts', credentials: creds }), accept: 'application/json' } });
    const account = /"Account"\s*:\s*"(\d+)"|<Account>(\d+)<\/Account>/.exec(text);
    return { ok: true, detail: `Signed in to AWS account ${account?.[1] ?? account?.[2] ?? 'unknown'}` };
  },
  async discover(ctx) {
    const creds = await awsCreds(ctx);
    const out: DiscoveredAgent[] = [];
    const label = ctx.config.account_label ? `${ctx.config.account_label} ` : '';
    for (const r of list(ctx.config.regions, ['us-east-1']).map(region)) {
      // Lambda functions: environment variables with AI keys or model endpoints.
      await tolerant(async () => {
        let marker: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const j: any = await awsGet(ctx, creds, r, 'lambda', `https://lambda.${r}.amazonaws.com/2015-03-31/functions/?MaxItems=50${marker ? `&Marker=${encodeURIComponent(marker)}` : ''}`);
          for (const fn of j.Functions ?? []) {
            const ev = scanSettings(fn.FunctionArn, fn.Environment?.Variables ?? {});
            push(out, shadowFinding({ platform: 'aws', id: fn.FunctionArn, name: `${label}Lambda ${fn.FunctionName}`, description: fn.Description ?? '', source: 'cloud', kind: 'compute', location: fn.FunctionArn, environment: r, evidence: ev }));
          }
          marker = j.NextMarker;
          if (!marker) break;
        }
      }, undefined);
      // SageMaker endpoints: self-hosted models.
      await tolerant(async () => {
        let next: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const j: any = await awsJson(ctx, creds, r, 'sagemaker', `api.sagemaker.${r}.amazonaws.com`, 'SageMaker.ListEndpoints', { MaxResults: 100, ...(next ? { NextToken: next } : {}) });
          for (const e of j.Endpoints ?? []) {
            push(out, shadowFinding({ platform: 'aws', id: e.EndpointArn, name: `${label}SageMaker endpoint ${e.EndpointName}`, source: 'cloud', kind: 'ai_resource', location: e.EndpointArn, environment: r,
              evidence: { signals: [resourceSignal('sagemaker endpoint', 'AWS SageMaker', e.EndpointArn)], secrets: [] } }));
          }
          next = j.NextToken;
          if (!next) break;
        }
      }, undefined);
      // Secrets Manager: AI keys kept for some workload (names only; values are never read).
      await tolerant(async () => {
        let next: string | undefined;
        for (let page = 0; page < MAX_PAGES; page++) {
          const j: any = await awsJson(ctx, creds, r, 'secretsmanager', `secretsmanager.${r}.amazonaws.com`, 'secretsmanager.ListSecrets', { MaxResults: 100, ...(next ? { NextToken: next } : {}) });
          for (const s of j.SecretList ?? []) {
            const provider = aiKeyProvider(`${s.Name} ${s.Description ?? ''}`);
            if (!provider) continue;
            const tags = Object.fromEntries((s.Tags ?? []).map((t: any) => [t.Key, t.Value]));
            push(out, keyFinding('aws', s.ARN, `${label}Secret ${s.Name}`, s.ARN, provider, { explicit_agent_id: tagged(tags) }, { environment: r }));
          }
          next = j.NextToken;
          if (!next) break;
        }
      }, undefined);
    }
    return out;
  }
};

// --- Azure ----------------------------------------------------------------------------------------

const ARM = 'https://management.azure.com';
async function arm(ctx: AdapterContext) {
  const c = await ctx.credential();
  const tenant = String(ctx.config.entra_tenant_id ?? '').trim();
  if (!/^[0-9a-zA-Z.-]{1,128}$/.test(tenant)) throw new Error('Invalid entra_tenant_id');
  const t = await clientCredentialsToken(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, c.client_id, c.client_secret, `${ARM}/.default`);
  return { authorization: `Bearer ${t}` };
}
async function armList(ctx: AdapterContext, h: Record<string, string>, first: string): Promise<any[]> {
  const items: any[] = [];
  let url: string | undefined = first;
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const j: any = await ctx.http.json(url, { headers: h });
    items.push(...(j.value ?? []));
    const next = j.nextLink;
    url = typeof next === 'string' && next.startsWith(`${ARM}/`) ? next : undefined;
  }
  return items;
}
const armId = (id: string) => id.split('/').map(encodeURIComponent).join('/');

export const azureScan: Adapter = {
  kind: 'azure_scan', title: 'Azure subscription scan for shadow AI', vendor: 'Microsoft', category: 'cloud', maturity: 'preview', functions: ['discover'],
  scopes: { read: ['Reader on the subscriptions', 'Microsoft.Web/sites/config/list/action (to read app settings)'], act: [] },
  configFields: [
    { key: 'entra_tenant_id', label: 'Entra tenant id', required: true },
    { key: 'subscription_ids', label: 'Subscription ids (comma separated; empty for all the app can read)', required: false },
    { key: 'scan_app_settings', label: 'Read App Service and Functions app settings', required: false, example: 'true' }
  ],
  async test(ctx) {
    const subs = await armList(ctx, await arm(ctx), `${ARM}/subscriptions?api-version=2022-12-01`);
    return { ok: true, detail: `Can read ${subs.length} subscription${subs.length === 1 ? '' : 's'}` };
  },
  async discover(ctx) {
    const h = await arm(ctx);
    const out: DiscoveredAgent[] = [];
    let subs = list(ctx.config.subscription_ids);
    if (!subs.length) subs = (await armList(ctx, h, `${ARM}/subscriptions?api-version=2022-12-01`)).map((s) => s.subscriptionId);
    for (const sub of subs) {
      if (!/^[0-9a-f-]{36}$/i.test(sub)) throw new Error(`Invalid subscription id ${sub}`);
      // Azure OpenAI and AI Services accounts, with their model deployments.
      const accounts = await tolerant(() => armList(ctx, h, `${ARM}/subscriptions/${sub}/providers/Microsoft.CognitiveServices/accounts?api-version=2024-10-01`), []);
      for (const a of accounts.filter((x) => ['openai', 'aiservices'].includes(String(x.kind).toLowerCase()))) {
        const deployments = await tolerant(() => armList(ctx, h, `${ARM}${armId(a.id)}/deployments?api-version=2024-10-01`), []);
        const signals: ShadowSignal[] = [resourceSignal(`${a.kind} account`, a.kind === 'OpenAI' ? 'Azure OpenAI' : 'Azure AI Foundry', a.id)];
        for (const d of deployments) if (d.properties?.model?.name) signals.push({ kind: 'model_name', value: String(d.properties.model.name).toLowerCase(), location: d.id });
        if (a.properties?.disableLocalAuth === false) signals.push({ kind: 'key_reference', value: 'API key sign-in enabled', provider: 'Azure OpenAI', location: a.id });
        push(out, shadowFinding({ platform: 'azure', id: String(a.id).toLowerCase(), name: `${a.kind} ${a.name}`, source: 'cloud', kind: 'ai_resource', location: a.id, environment: a.location,
          evidence: { signals, secrets: [], explicit_agent_id: tagged(a.tags) } }));
      }
      // Azure AI Foundry hubs and projects.
      const workspaces = await tolerant(() => armList(ctx, h, `${ARM}/subscriptions/${sub}/providers/Microsoft.MachineLearningServices/workspaces?api-version=2024-10-01`), []);
      for (const w of workspaces.filter((x) => ['hub', 'project'].includes(String(x.kind).toLowerCase()))) {
        push(out, shadowFinding({ platform: 'azure', id: String(w.id).toLowerCase(), name: `AI Foundry ${String(w.kind).toLowerCase()} ${w.name}`, source: 'cloud', kind: 'ai_resource', location: w.id, environment: w.location,
          evidence: { signals: [resourceSignal(`foundry ${String(w.kind).toLowerCase()}`, 'Azure AI Foundry', w.id)], secrets: [], explicit_agent_id: tagged(w.tags) } }));
      }
      // App Service and Functions: app settings with AI keys or model endpoints.
      if (ctx.config.scan_app_settings !== false && ctx.config.scan_app_settings !== 'false') {
        const sites = await tolerant(() => armList(ctx, h, `${ARM}/subscriptions/${sub}/providers/Microsoft.Web/sites?api-version=2023-12-01`), []);
        for (const s of sites.slice(0, 1000)) {
          const settings: any = await tolerant(() => ctx.http.json(`${ARM}${armId(s.id)}/config/appsettings/list?api-version=2023-12-01`, { method: 'POST', headers: h }), {});
          const ev = scanSettings(s.id, settings.properties ?? {});
          ev.explicit_agent_id = tagged(s.tags);
          push(out, shadowFinding({ platform: 'azure', id: String(s.id).toLowerCase(), name: `${String(s.kind ?? '').includes('functionapp') ? 'Function app' : 'Web app'} ${s.name}`, source: 'cloud', kind: 'compute', location: s.id, environment: s.location, evidence: ev }));
        }
      }
    }
    return out;
  }
};

// --- Google Cloud ---------------------------------------------------------------------------------

const gcpTokens = new Map<string, { token: string; exp: number }>();
async function gcp(ctx: AdapterContext) {
  const c = await ctx.credential();
  if (!c.client_email || !c.private_key) throw new Error('The credential needs the service account client_email and private_key');
  const hit = gcpTokens.get(c.client_email + c.private_key.slice(-32));
  if (hit && hit.exp > Date.now() + 60_000) return { authorization: `Bearer ${hit.token}` };
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/cloud-platform.read-only' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' }).setIssuer(c.client_email).setAudience('https://oauth2.googleapis.com/token').setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(await importPKCS8(c.private_key.replace(/\\n/g, '\n'), 'RS256'));
  const j: any = await ctx.http.json('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString() });
  if (!j.access_token) throw new Error('Google token endpoint returned no access_token');
  if (gcpTokens.size > 1000) gcpTokens.clear();
  gcpTokens.set(c.client_email + c.private_key.slice(-32), { token: j.access_token, exp: Date.now() + Number(j.expires_in ?? 3600) * 1000 });
  return { authorization: `Bearer ${j.access_token}` };
}
async function gcpList(ctx: AdapterContext, h: Record<string, string>, url: string, field: string): Promise<any[]> {
  const items: any[] = [];
  let token: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const j: any = await ctx.http.json(`${url}${url.includes('?') ? '&' : '?'}pageSize=100${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, { headers: h });
    items.push(...(j[field] ?? []));
    token = j.nextPageToken;
    if (!token) break;
  }
  return items;
}
const AI_APIS = new Set(['generativelanguage.googleapis.com', 'aiplatform.googleapis.com']);
const short = (name: string) => String(name).split('/').pop();

export const gcpScan: Adapter = {
  kind: 'gcp_scan', title: 'Google Cloud project scan for shadow AI', vendor: 'Google Cloud', category: 'cloud', maturity: 'preview', functions: ['discover'],
  scopes: { read: ['roles/viewer', 'roles/serviceusage.apiKeysViewer'], act: [] },
  configFields: [
    { key: 'project_ids', label: 'Project ids (comma separated)', required: true, example: 'acme-prod,acme-data' },
    { key: 'vertex_regions', label: 'Vertex AI regions to list endpoints in', required: false, example: 'us-central1,europe-west4' }
  ],
  async test(ctx) {
    const h = await gcp(ctx);
    const p = list(ctx.config.project_ids)[0];
    if (!p) throw new Error('Set project_ids');
    const j: any = await ctx.http.json(`https://cloudresourcemanager.googleapis.com/v3/projects/${encodeURIComponent(p)}`, { headers: h });
    return { ok: true, detail: `Can read project ${j.displayName ?? p}` };
  },
  async discover(ctx) {
    const h = await gcp(ctx);
    const out: DiscoveredAgent[] = [];
    for (const p of list(ctx.config.project_ids)) {
      if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(p)) throw new Error(`Invalid project id ${p}`);
      // Cloud Run services and Cloud Functions: environment with AI keys or model endpoints.
      const services = await tolerant(() => gcpList(ctx, h, `https://run.googleapis.com/v2/projects/${p}/locations/-/services`, 'services'), []);
      for (const s of services) {
        const env: Record<string, string> = {};
        for (const c of s.template?.containers ?? []) for (const e of c.env ?? []) env[e.name] = e.value ?? (e.valueSource?.secretKeyRef ? `projects/${p}/secrets/${e.valueSource.secretKeyRef.secret}` : '');
        const ev = scanSettings(s.name, env);
        ev.explicit_agent_id = tagged(s.labels);
        push(out, shadowFinding({ platform: 'gcp', id: s.name, name: `Cloud Run ${short(s.name)}`, description: s.description ?? '', source: 'cloud', kind: 'compute', location: s.name, url: s.uri, creator: s.creator, environment: p, evidence: ev }));
      }
      const fns = await tolerant(() => gcpList(ctx, h, `https://cloudfunctions.googleapis.com/v2/projects/${p}/locations/-/functions`, 'functions'), []);
      for (const f of fns) {
        const env: Record<string, string> = { ...(f.serviceConfig?.environmentVariables ?? {}) };
        for (const s of f.serviceConfig?.secretEnvironmentVariables ?? []) env[s.key] = `projects/${p}/secrets/${s.secret}`;
        const ev = scanSettings(f.name, env);
        ev.explicit_agent_id = tagged(f.labels);
        push(out, shadowFinding({ platform: 'gcp', id: f.name, name: `Cloud Function ${short(f.name)}`, description: f.description ?? '', source: 'cloud', kind: 'compute', location: f.name, url: f.url, environment: p, evidence: ev }));
      }
      // API keys that can call Gemini or Vertex AI.
      const keys = await tolerant(() => gcpList(ctx, h, `https://apikeys.googleapis.com/v2/projects/${p}/locations/global/keys`, 'keys'), []);
      const gemini: any = await tolerant(() => ctx.http.json(`https://serviceusage.googleapis.com/v1/projects/${p}/services/generativelanguage.googleapis.com`, { headers: h }), {});
      for (const k of keys) {
        const targets: string[] = (k.restrictions?.apiTargets ?? []).map((t: any) => t.service);
        const ai = targets.some((t) => AI_APIS.has(t)) || (!targets.length && gemini.state === 'ENABLED');
        if (!ai) continue;
        push(out, keyFinding('gcp', k.name, `API key ${k.displayName || short(k.name)}`, k.name, 'Google', {
          signals: targets.length ? [] : [{ kind: 'key_reference', value: 'unrestricted key in a project with the Gemini API enabled', provider: 'Google', location: k.name }]
        }, { environment: p }));
      }
      // Vertex AI endpoints: deployed models.
      for (const r of list(ctx.config.vertex_regions)) {
        if (!/^[a-z]+-[a-z]+\d$/.test(r)) throw new Error(`Invalid region ${r}`);
        const eps = await tolerant(() => gcpList(ctx, h, `https://${r}-aiplatform.googleapis.com/v1/projects/${p}/locations/${r}/endpoints`, 'endpoints'), []);
        for (const e of eps) {
          const signals: ShadowSignal[] = [resourceSignal('vertex endpoint', 'Google Vertex AI', e.name)];
          for (const m of e.deployedModels ?? []) if (m.model) signals.push({ kind: 'model_name', value: short(m.model)!, location: e.name });
          push(out, shadowFinding({ platform: 'gcp', id: e.name, name: `Vertex endpoint ${e.displayName ?? short(e.name)}`, source: 'cloud', kind: 'ai_resource', location: e.name, environment: p, evidence: { signals, secrets: [], explicit_agent_id: tagged(e.labels) } }));
        }
      }
      // Secret Manager: AI keys kept for some workload (names only).
      const secrets = await tolerant(() => gcpList(ctx, h, `https://secretmanager.googleapis.com/v1/projects/${p}/secrets`, 'secrets'), []);
      for (const s of secrets) {
        const provider = aiKeyProvider(short(s.name)!);
        if (provider) push(out, keyFinding('gcp', s.name, `Secret ${short(s.name)}`, s.name, provider, { explicit_agent_id: tagged(s.labels) }, { environment: p }));
      }
    }
    return out;
  }
};
