import { sha256 } from '../../../lib/crypto.js';

/**
 * Shadow AI detectors (FR-DSC-06). Pure functions over file text and key/value settings, shared by
 * the code repository scanners (GitHub, GitLab) and the cloud account scanners (AWS, Azure, Google Cloud).
 *
 * Secret values never leave this module: a found key is reduced to its provider, where it was found,
 * a short fingerprint (to recognise the same key in several places and across runs) and its last
 * four characters.
 */

export type SignalKind = 'agent_framework' | 'model_sdk' | 'mcp' | 'model_endpoint' | 'model_name' | 'key_reference' | 'ai_resource' | 'manifest';

export interface ShadowSignal {
  kind: SignalKind;
  /** Package, host, model or resource type that matched, e.g. "langgraph" or "api.openai.com". */
  value: string;
  provider?: string;
  /** File path, setting name or resource id where it was seen. */
  location: string;
}

export interface ExposedSecret {
  provider: string;
  label: string;
  fingerprint: string;
  last4: string;
  location: string;
  line?: number;
}

export interface ShadowEvidence {
  signals: ShadowSignal[];
  secrets: ExposedSecret[];
  /** Registry id or slug from an agent manifest or resource tag: the code is already registered. */
  explicit_agent_id?: string;
}

interface Pkg { provider: string; kind: 'agent_framework' | 'model_sdk' | 'mcp' }

// Dependency names by ecosystem. Agent frameworks mark the code as an agent, model SDKs as model use.
const NPM: Record<string, Pkg> = {
  openai: { provider: 'OpenAI', kind: 'model_sdk' },
  '@openai/agents': { provider: 'OpenAI', kind: 'agent_framework' },
  '@anthropic-ai/sdk': { provider: 'Anthropic', kind: 'model_sdk' },
  '@anthropic-ai/claude-agent-sdk': { provider: 'Anthropic', kind: 'agent_framework' },
  '@anthropic-ai/bedrock-sdk': { provider: 'Anthropic', kind: 'model_sdk' },
  '@anthropic-ai/vertex-sdk': { provider: 'Anthropic', kind: 'model_sdk' },
  '@google/generative-ai': { provider: 'Google', kind: 'model_sdk' },
  '@google/genai': { provider: 'Google', kind: 'model_sdk' },
  '@google-cloud/vertexai': { provider: 'Google', kind: 'model_sdk' },
  '@aws-sdk/client-bedrock-runtime': { provider: 'AWS Bedrock', kind: 'model_sdk' },
  '@aws-sdk/client-bedrock-agent-runtime': { provider: 'AWS Bedrock', kind: 'agent_framework' },
  '@azure/openai': { provider: 'Azure OpenAI', kind: 'model_sdk' },
  '@azure/ai-projects': { provider: 'Azure AI Foundry', kind: 'agent_framework' },
  '@azure/ai-agents': { provider: 'Azure AI Foundry', kind: 'agent_framework' },
  'cohere-ai': { provider: 'Cohere', kind: 'model_sdk' },
  '@mistralai/mistralai': { provider: 'Mistral', kind: 'model_sdk' },
  'groq-sdk': { provider: 'Groq', kind: 'model_sdk' },
  ai: { provider: 'Vercel AI SDK', kind: 'model_sdk' },
  langchain: { provider: 'LangChain', kind: 'agent_framework' },
  '@langchain/core': { provider: 'LangChain', kind: 'agent_framework' },
  '@langchain/langgraph': { provider: 'LangGraph', kind: 'agent_framework' },
  llamaindex: { provider: 'LlamaIndex', kind: 'agent_framework' },
  '@mastra/core': { provider: 'Mastra', kind: 'agent_framework' },
  '@modelcontextprotocol/sdk': { provider: 'MCP', kind: 'mcp' }
};
const PYPI: Record<string, Pkg> = {
  openai: { provider: 'OpenAI', kind: 'model_sdk' },
  'openai-agents': { provider: 'OpenAI', kind: 'agent_framework' },
  anthropic: { provider: 'Anthropic', kind: 'model_sdk' },
  'claude-agent-sdk': { provider: 'Anthropic', kind: 'agent_framework' },
  'google-generativeai': { provider: 'Google', kind: 'model_sdk' },
  'google-genai': { provider: 'Google', kind: 'model_sdk' },
  'google-adk': { provider: 'Google', kind: 'agent_framework' },
  'google-cloud-aiplatform': { provider: 'Google', kind: 'model_sdk' },
  vertexai: { provider: 'Google', kind: 'model_sdk' },
  'azure-ai-projects': { provider: 'Azure AI Foundry', kind: 'agent_framework' },
  'azure-ai-agents': { provider: 'Azure AI Foundry', kind: 'agent_framework' },
  cohere: { provider: 'Cohere', kind: 'model_sdk' },
  mistralai: { provider: 'Mistral', kind: 'model_sdk' },
  groq: { provider: 'Groq', kind: 'model_sdk' },
  litellm: { provider: 'LiteLLM', kind: 'model_sdk' },
  transformers: { provider: 'Hugging Face', kind: 'model_sdk' },
  'huggingface-hub': { provider: 'Hugging Face', kind: 'model_sdk' },
  langchain: { provider: 'LangChain', kind: 'agent_framework' },
  'langchain-core': { provider: 'LangChain', kind: 'agent_framework' },
  langgraph: { provider: 'LangGraph', kind: 'agent_framework' },
  'llama-index': { provider: 'LlamaIndex', kind: 'agent_framework' },
  'llama-index-core': { provider: 'LlamaIndex', kind: 'agent_framework' },
  crewai: { provider: 'CrewAI', kind: 'agent_framework' },
  'autogen-agentchat': { provider: 'AutoGen', kind: 'agent_framework' },
  pyautogen: { provider: 'AutoGen', kind: 'agent_framework' },
  'ag2': { provider: 'AutoGen', kind: 'agent_framework' },
  'semantic-kernel': { provider: 'Semantic Kernel', kind: 'agent_framework' },
  'haystack-ai': { provider: 'Haystack', kind: 'agent_framework' },
  'pydantic-ai': { provider: 'Pydantic AI', kind: 'agent_framework' },
  smolagents: { provider: 'Hugging Face', kind: 'agent_framework' },
  dspy: { provider: 'DSPy', kind: 'agent_framework' },
  mcp: { provider: 'MCP', kind: 'mcp' },
  fastmcp: { provider: 'MCP', kind: 'mcp' }
};
const GO: Record<string, Pkg> = {
  'github.com/openai/openai-go': { provider: 'OpenAI', kind: 'model_sdk' },
  'github.com/sashabaranov/go-openai': { provider: 'OpenAI', kind: 'model_sdk' },
  'github.com/anthropics/anthropic-sdk-go': { provider: 'Anthropic', kind: 'model_sdk' },
  'google.golang.org/genai': { provider: 'Google', kind: 'model_sdk' },
  'github.com/tmc/langchaingo': { provider: 'LangChain', kind: 'agent_framework' },
  'github.com/cloudwego/eino': { provider: 'Eino', kind: 'agent_framework' },
  'github.com/mark3labs/mcp-go': { provider: 'MCP', kind: 'mcp' },
  'github.com/modelcontextprotocol/go-sdk': { provider: 'MCP', kind: 'mcp' }
};
// Maven group:artifact prefixes and NuGet ids (matched case-insensitively against the manifest text).
const JVM_DOTNET: [RegExp, Pkg][] = [
  [/com\.openai[^\n]{0,80}openai-java/i, { provider: 'OpenAI', kind: 'model_sdk' }],
  [/com\.anthropic[^\n]{0,80}anthropic-java/i, { provider: 'Anthropic', kind: 'model_sdk' }],
  [/dev\.langchain4j/i, { provider: 'LangChain4j', kind: 'agent_framework' }],
  [/org\.springframework\.ai/i, { provider: 'Spring AI', kind: 'model_sdk' }],
  [/com\.google\.genai/i, { provider: 'Google', kind: 'model_sdk' }],
  [/Include="Azure\.AI\.OpenAI"/i, { provider: 'Azure OpenAI', kind: 'model_sdk' }],
  [/Include="OpenAI"/i, { provider: 'OpenAI', kind: 'model_sdk' }],
  [/Include="Anthropic(\.SDK)?"/i, { provider: 'Anthropic', kind: 'model_sdk' }],
  [/Include="Microsoft\.SemanticKernel[^"]*"/i, { provider: 'Semantic Kernel', kind: 'agent_framework' }],
  [/Include="Microsoft\.Extensions\.AI[^"]*"/i, { provider: 'Microsoft.Extensions.AI', kind: 'model_sdk' }],
  [/Include="Azure\.AI\.(Projects|Agents[^"]*)"/i, { provider: 'Azure AI Foundry', kind: 'agent_framework' }],
  [/Include="ModelContextProtocol[^"]*"/i, { provider: 'MCP', kind: 'mcp' }]
];

const ENDPOINTS: [RegExp, string][] = [
  [/\bapi\.openai\.com\b/i, 'OpenAI'],
  [/\bapi\.anthropic\.com\b/i, 'Anthropic'],
  [/\b[a-z0-9-]+\.openai\.azure\.com\b/i, 'Azure OpenAI'],
  [/\b[a-z0-9-]+\.services\.ai\.azure\.com\b/i, 'Azure AI Foundry'],
  [/\bgenerativelanguage\.googleapis\.com\b/i, 'Google'],
  [/\b[a-z0-9-]+-aiplatform\.googleapis\.com\b/i, 'Google Vertex AI'],
  [/\bbedrock-(?:agent-)?runtime\.[a-z0-9-]+\.amazonaws\.com\b/i, 'AWS Bedrock'],
  [/\bapi\.mistral\.ai\b/i, 'Mistral'],
  [/\bapi\.cohere\.(?:ai|com)\b/i, 'Cohere'],
  [/\bapi\.groq\.com\b/i, 'Groq'],
  [/\bapi\.x\.ai\b/i, 'xAI'],
  [/\bapi\.deepseek\.com\b/i, 'DeepSeek'],
  [/\bapi\.perplexity\.ai\b/i, 'Perplexity'],
  [/\bopenrouter\.ai\/api\b/i, 'OpenRouter'],
  [/\bapi-inference\.huggingface\.co\b/i, 'Hugging Face'],
  [/\bapi\.together\.(?:xyz|ai)\b/i, 'Together AI']
];

const MODEL_NAMES = /\b(gpt-(?:4o|4\.1|4|5|3\.5-turbo)(?:-[a-z0-9.]+)?|o[134](?:-mini|-pro)?|claude-(?:opus|sonnet|haiku|fable|3|3-5|3-7)[a-z0-9.-]*|gemini-(?:[0-9.]+)-(?:pro|flash)[a-z0-9.-]*|mistral-(?:large|medium|small)[a-z0-9.-]*|llama-?3[a-z0-9.-]*|command-r[a-z0-9+-]*|grok-[0-9a-z.-]+|deepseek-(?:chat|reasoner|r1|v3))\b/gi;

// Environment variable names that hold an AI provider key. A reference (no literal value) is a usage
// signal; an assignment with a literal value is an exposed secret.
const KEY_VARS: [RegExp, string][] = [
  [/\bOPENAI_API_KEY\b/, 'OpenAI'], [/\bAZURE_OPENAI_(?:API_)?KEY\b/, 'Azure OpenAI'], [/\bANTHROPIC_API_KEY\b/, 'Anthropic'],
  [/\b(?:GEMINI|GOOGLE_GENAI)_API_KEY\b/, 'Google'], [/\bCOHERE_API_KEY\b/, 'Cohere'], [/\bMISTRAL_API_KEY\b/, 'Mistral'],
  [/\bGROQ_API_KEY\b/, 'Groq'], [/\bXAI_API_KEY\b/, 'xAI'], [/\bDEEPSEEK_API_KEY\b/, 'DeepSeek'], [/\bHF_TOKEN\b|\bHUGGINGFACE(?:HUB)?_(?:API_)?TOKEN\b/, 'Hugging Face'],
  [/\bOPENROUTER_API_KEY\b/, 'OpenRouter'], [/\bPERPLEXITY_API_KEY\b/, 'Perplexity'], [/\bTOGETHER_API_KEY\b/, 'Together AI']
];

// Provider key formats. Prefixes are the vendors' documented or long-observed key prefixes.
const SECRET_PATTERNS: { re: RegExp; provider: string; label: string }[] = [
  { re: /\bsk-ant-(?:api|admin|oat)\d{2}-[A-Za-z0-9_-]{40,}/g, provider: 'Anthropic', label: 'Anthropic API key' },
  { re: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}/g, provider: 'OpenAI', label: 'OpenAI API key' },
  { re: /\bsk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}\b/g, provider: 'OpenAI', label: 'OpenAI API key (legacy)' },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, provider: 'Google', label: 'Google API key (Gemini or other Google APIs)' },
  { re: /\bhf_[A-Za-z0-9]{34,40}\b/g, provider: 'Hugging Face', label: 'Hugging Face token' },
  { re: /\bgsk_[A-Za-z0-9]{48,56}\b/g, provider: 'Groq', label: 'Groq API key' },
  { re: /\bxai-[A-Za-z0-9]{70,90}\b/g, provider: 'xAI', label: 'xAI API key' },
  { re: /\bpplx-[A-Za-z0-9]{40,56}\b/g, provider: 'Perplexity', label: 'Perplexity API key' },
  { re: /\br8_[A-Za-z0-9]{37}\b/g, provider: 'Replicate', label: 'Replicate API token' },
  { re: /\bsk-or-v1-[a-f0-9]{64}\b/g, provider: 'OpenRouter', label: 'OpenRouter API key' }
];
// KEY_VAR = "literal" with no recognisable prefix (Azure OpenAI, Cohere, Mistral keys have none).
const ASSIGNMENT = /\b([A-Z][A-Z0-9_]*(?:API_KEY|_KEY|_TOKEN))\b["']?\s*(?:=|:|=>)\s*["']?([A-Za-z0-9_\-./+]{24,200})/g;
const PLACEHOLDER = /^(?:x+|\*+|<.*|\$\{?.*|your|changeme|replace|example|dummy|test|fake|placeholder|sk-\.\.\.|none|null|todo)/i;

function lineOf(text: string, index: number): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < index; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

/** Shannon entropy in bits per character: real keys sit above ~3.5, words and placeholders below. */
export function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) { const p = c / s.length; h -= p * Math.log2(p); }
  return h;
}

export function redactSecret(value: string, provider: string, label: string, location: string, line?: number): ExposedSecret {
  return { provider, label, fingerprint: sha256(value).slice(0, 16), last4: value.slice(-4), location, ...(line ? { line } : {}) };
}

function addPkg(out: ShadowSignal[], name: string, table: Record<string, Pkg>, location: string) {
  const key = name.trim().toLowerCase().replace(/_/g, '-');
  const hit = table[key] ?? (key.startsWith('@langchain/') ? table['@langchain/core'] : key.startsWith('langchain-') ? table['langchain-core'] : key.startsWith('llama-index-') ? table['llama-index-core'] : undefined);
  if (hit) out.push({ kind: hit.kind, value: key, provider: hit.provider, location });
}

/** Dependencies declared in a package manifest or lock-free requirements file. */
export function scanManifest(path: string, text: string): ShadowSignal[] {
  const out: ShadowSignal[] = [];
  const base = path.split('/').pop()!.toLowerCase();
  if (base === 'package.json') {
    try {
      const j = JSON.parse(text);
      for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) for (const n of Object.keys(j?.[k] ?? {})) addPkg(out, n, NPM, path);
    } catch { /* not JSON: ignore */ }
  } else if (/^requirements.*\.(txt|in)$/.test(base) || base === 'pipfile' || base === 'setup.py' || base === 'setup.cfg' || base === 'pyproject.toml' || base === 'environment.yml') {
    // Package names at the start of a requirement, inside quotes (pyproject, setup.py) or as TOML keys (Poetry, Pipfile).
    const re = /(?:^|["'\s,[])([A-Za-z][A-Za-z0-9._-]{1,60})\s*(?:\[[^\]]*\])?\s*(?:[=<>!~;"',]|$|\s*=\s*["{])/gm;
    for (const m of text.matchAll(re)) addPkg(out, m[1], PYPI, path);
  } else if (base === 'go.mod') {
    for (const m of text.matchAll(/^\s*(?:require\s+)?([a-z0-9.\-]+\/[^\s]+)\s+v[0-9]/gm)) {
      const mod = m[1].replace(/\/v\d+$/, '');
      if (GO[mod]) out.push({ kind: GO[mod].kind, value: mod, provider: GO[mod].provider, location: path });
    }
  } else if (base === 'pom.xml' || base.startsWith('build.gradle') || base.endsWith('.csproj') || base === 'directory.packages.props') {
    for (const [re, p] of JVM_DOTNET) {
      const m = re.exec(text);
      if (m) out.push({ kind: p.kind, value: m[0].replace(/^Include="|"$/g, ''), provider: p.provider, location: path });
    }
  }
  return dedupeSignals(out);
}

export const MANIFEST_FILES = /(^|\/)(package\.json|requirements[^/]*\.(txt|in)|pyproject\.toml|pipfile|setup\.py|setup\.cfg|environment\.yml|go\.mod|pom\.xml|build\.gradle(\.kts)?|[^/]+\.csproj|directory\.packages\.props)$/i;

/** Endpoint hosts, model names, key variables and literal keys in any text file (source, config, .env). */
export function scanText(path: string, text: string): ShadowEvidence {
  const signals: ShadowSignal[] = [];
  const secrets: ExposedSecret[] = [];
  for (const [re, provider] of ENDPOINTS) {
    const m = re.exec(text);
    if (m) signals.push({ kind: 'model_endpoint', value: m[0].toLowerCase(), provider, location: path });
  }
  const models = new Set<string>();
  for (const m of text.matchAll(MODEL_NAMES)) { models.add(m[1].toLowerCase()); if (models.size >= 20) break; }
  for (const v of models) signals.push({ kind: 'model_name', value: v, location: path });
  for (const [re, provider] of KEY_VARS) {
    const m = re.exec(text);
    if (m) signals.push({ kind: 'key_reference', value: m[0], provider, location: path });
  }
  const seen = new Set<string>();
  for (const p of SECRET_PATTERNS) {
    for (const m of text.matchAll(p.re)) {
      if (seen.has(m[0])) continue;
      seen.add(m[0]);
      secrets.push(redactSecret(m[0], p.provider, p.label, path, lineOf(text, m.index!)));
    }
  }
  for (const m of text.matchAll(ASSIGNMENT)) {
    const [, name, value] = m;
    if (seen.has(value)) continue;
    const provider = KEY_VARS.find(([re]) => re.test(name))?.[1];
    if (!provider || PLACEHOLDER.test(value) || entropy(value) < 3.5) continue;
    seen.add(value);
    secrets.push(redactSecret(value, provider, `${provider} key in ${name}`, path, lineOf(text, m.index!)));
  }
  return { signals: dedupeSignals(signals), secrets };
}

/**
 * Environment variables or app settings of a cloud resource (Lambda, Cloud Run, App Service):
 * a setting named like an AI key, or a value that is a known key format or a model endpoint.
 */
export function scanSettings(resource: string, settings: Record<string, unknown>): ShadowEvidence {
  const signals: ShadowSignal[] = [];
  const secrets: ExposedSecret[] = [];
  for (const [name, raw] of Object.entries(settings ?? {})) {
    if (typeof raw !== 'string') continue;
    const location = `${resource}#${name}`;
    const provider = KEY_VARS.find(([re]) => re.test(name))?.[1];
    // A reference to a secret store (Key Vault, Secrets Manager, Secret Manager) is the right pattern: a signal, not an exposure.
    const isReference = /^@Microsoft\.KeyVault\(|^arn:aws:secretsmanager:|^\{\{resolve:|^projects\/[^/]+\/secrets\//.test(raw);
    const fromText = scanText(location, raw);
    signals.push(...fromText.signals);
    if (provider) {
      signals.push({ kind: 'key_reference', value: name, provider, location });
      if (!isReference && !fromText.secrets.length && raw.length >= 20 && !PLACEHOLDER.test(raw) && entropy(raw) >= 3.5) {
        secrets.push(redactSecret(raw, provider, `${provider} key in setting ${name}`, location));
      }
    }
    if (!isReference) secrets.push(...fromText.secrets.map((s) => ({ ...s, location })));
  }
  return { signals: dedupeSignals(signals), secrets: dedupeSecrets(secrets) };
}

/** An agent manifest checked into the repository means the code is already registered. */
export function scanAgentManifest(text: string, apiVersion: string): string | undefined {
  if (!new RegExp(`^apiVersion:\\s*["']?${apiVersion.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}["']?\\s*$`, 'm').test(text) || !/^kind:\s*["']?Agent["']?\s*$/m.test(text)) return undefined;
  const slug = /^\s+slug:\s*["']?([a-z0-9][a-z0-9-]{0,99})["']?\s*$/m.exec(text)?.[1];
  const id = /^\s+agent_id:\s*["']?([0-9a-f-]{36})["']?\s*$/m.exec(text)?.[1];
  return id ?? slug;
}

export function dedupeSignals(s: ShadowSignal[]): ShadowSignal[] {
  const seen = new Set<string>();
  return s.filter((x) => { const k = `${x.kind}|${x.value}|${x.location}`; if (seen.has(k)) return false; seen.add(k); return true; });
}
export function dedupeSecrets(s: ExposedSecret[]): ExposedSecret[] {
  const seen = new Set<string>();
  return s.filter((x) => { const k = `${x.fingerprint}|${x.location}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

export function mergeEvidence(...all: ShadowEvidence[]): ShadowEvidence {
  return {
    signals: dedupeSignals(all.flatMap((e) => e.signals)),
    secrets: dedupeSecrets(all.flatMap((e) => e.secrets)),
    explicit_agent_id: all.find((e) => e.explicit_agent_id)?.explicit_agent_id
  };
}

export interface EvidenceSummary {
  is_ai: boolean;
  is_agent: boolean;
  providers: string[];
  frameworks: string[];
  models: string[];
  endpoints: string[];
  mcp: boolean;
  secret_count: number;
}

/**
 * Is this AI use? A bare model name or key variable name is too weak on its own (docs, tests);
 * an SDK, framework, endpoint, AI cloud resource or a literal key is enough.
 */
export function summarize(e: ShadowEvidence): EvidenceSummary {
  const strong = e.signals.some((s) => ['agent_framework', 'model_sdk', 'mcp', 'model_endpoint', 'ai_resource'].includes(s.kind));
  const keyRefs = e.signals.filter((s) => s.kind === 'key_reference').length;
  const uniq = (xs: (string | undefined)[]) => [...new Set(xs.filter(Boolean) as string[])].sort();
  return {
    is_ai: strong || e.secrets.length > 0 || keyRefs > 0 && e.signals.some((s) => s.kind === 'model_name'),
    is_agent: e.signals.some((s) => s.kind === 'agent_framework' || s.kind === 'mcp'),
    providers: uniq([...e.signals.filter((s) => s.kind !== 'agent_framework' && s.kind !== 'mcp').map((s) => s.provider), ...e.secrets.map((s) => s.provider)]),
    frameworks: uniq(e.signals.filter((s) => s.kind === 'agent_framework').map((s) => s.provider)),
    models: uniq(e.signals.filter((s) => s.kind === 'model_name').map((s) => s.value)).slice(0, 20),
    endpoints: uniq(e.signals.filter((s) => s.kind === 'model_endpoint').map((s) => s.value)),
    mcp: e.signals.some((s) => s.kind === 'mcp'),
    secret_count: new Set(e.secrets.map((s) => s.fingerprint)).size
  };
}

const AI_KEY_NAMES: [RegExp, string][] = [
  [/openai|gpt/i, 'OpenAI'], [/anthropic|claude/i, 'Anthropic'], [/gemini|genai|generative-?language/i, 'Google'], [/mistral/i, 'Mistral'],
  [/cohere/i, 'Cohere'], [/groq/i, 'Groq'], [/hugging-?face|\bhf[_-]?token/i, 'Hugging Face'], [/\bxai\b|grok/i, 'xAI'], [/deepseek/i, 'DeepSeek'],
  [/perplexity|pplx/i, 'Perplexity'], [/openrouter/i, 'OpenRouter'], [/\bllm\b|[_-]llm[_-]?|llm[_-]/i, 'LLM provider']
];

/** Provider an AI key is for, judged by the name of the secret or key that stores it. */
export function aiKeyProvider(name: string): string | undefined {
  return AI_KEY_NAMES.find(([re]) => re.test(name))?.[1];
}
