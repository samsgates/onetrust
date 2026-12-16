import { MANIFEST_FILES, mergeEvidence, scanAgentManifest, scanManifest, scanText, type ShadowEvidence } from './detectors.js';

export interface RepoFile { path: string; size?: number; ref: string }

const SKIP_DIRS = /(^|\/)(node_modules|vendor|third_party|dist|build|out|target|\.git|\.venv|venv|site-packages|__pycache__|\.next|coverage|bower_components)\//i;
const SKIP_FILES = /(\.min\.js|\.map|\.lock|-lock\.json|\.svg|\.png|\.jpe?g|\.gif|\.pdf|\.zip|\.woff2?|\.ico|\.bin|\.onnx|\.pt|\.safetensors)$/i;
const AGENT_MANIFEST = /(^|\/)[^/]*agent[^/]*\.ya?ml$/i;
const CONFIG = /(^|\/)(\.env(\.[^/]*)?|[^/]+\.env|docker-compose[^/]*\.ya?ml|compose\.ya?ml|appsettings[^/]*\.json|(config|settings)[^/]*\.(json|ya?ml|toml|ini|py)|[^/]+\.tfvars|\.github\/workflows\/[^/]+\.ya?ml|values[^/]*\.ya?ml|serverless\.ya?ml|template\.ya?ml)$/i;
const SOURCE = /\.(py|ts|tsx|js|mjs|cjs|go|java|kt|cs|rb|ipynb|php|rs)$/i;
const AI_NAMED = /(agent|llm|ai[_./-]|[_./-]ai|bot|chat|prompt|openai|anthropic|claude|gpt|gemini|bedrock|langchain|langgraph|crew|mcp|rag|assistant|copilot|completion|embedding)/i;
const ENTRY = /(^|\/)(main|app|index|server|handler|lambda_function|function_app|bot|agent)\.(py|ts|js|mjs|go|java|cs)$/i;
export const MAX_FILE_BYTES = 300_000;

/**
 * Which files to read in a repository, in priority order, so a scan stays inside its API budget:
 * dependency manifests and agent manifests, then config and env files (where keys leak), then
 * source files whose path suggests AI, then entry points near the root.
 */
export function pickFiles(files: RepoFile[], max: number): RepoFile[] {
  const usable = files.filter((f) => !SKIP_DIRS.test(f.path) && !SKIP_FILES.test(f.path) && (f.size === undefined || f.size <= MAX_FILE_BYTES));
  const tiers: RepoFile[][] = [[], [], [], []];
  for (const f of usable) {
    if (MANIFEST_FILES.test(f.path) || AGENT_MANIFEST.test(f.path)) tiers[0].push(f);
    else if (CONFIG.test(f.path)) tiers[1].push(f);
    else if (SOURCE.test(f.path) && AI_NAMED.test(f.path)) tiers[2].push(f);
    else if (ENTRY.test(f.path) && f.path.split('/').length <= 3) tiers[3].push(f);
  }
  const byDepth = (a: RepoFile, b: RepoFile) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path);
  const out: RepoFile[] = [];
  // Manifests may take at most half the budget, so a large monorepo still gets its config and source read.
  const manifests = tiers[0].sort(byDepth);
  const cap = Math.max(1, Math.floor(max / 2));
  out.push(...manifests.slice(0, cap));
  for (const t of tiers.slice(1)) for (const f of t.sort(byDepth)) { if (out.length >= max) break; out.push(f); }
  // Budget left over after config and source goes back to the remaining manifests.
  for (const f of manifests.slice(cap)) { if (out.length >= max) break; out.push(f); }
  return out.slice(0, max);
}

/** Read the picked files (a few at a time) and run the detectors over them. */
export async function scanRepoFiles(files: RepoFile[], fetchText: (f: RepoFile) => Promise<string>, manifestApiVersion: string, concurrency = 4): Promise<ShadowEvidence> {
  const parts: ShadowEvidence[] = [];
  let next = 0;
  async function worker() {
    while (next < files.length) {
      const f = files[next++];
      let text: string;
      try { text = (await fetchText(f)).slice(0, MAX_FILE_BYTES); } catch { continue; }
      const ev: ShadowEvidence = { signals: [], secrets: [] };
      if (MANIFEST_FILES.test(f.path)) ev.signals.push(...scanManifest(f.path, text));
      if (AGENT_MANIFEST.test(f.path)) ev.explicit_agent_id = scanAgentManifest(text, manifestApiVersion);
      const t = scanText(f.path, f.path.endsWith('.ipynb') ? notebookSource(text) : text);
      ev.signals.push(...t.signals);
      ev.secrets.push(...t.secrets);
      // Imports in source are as good as a manifest entry for SDK detection.
      if (SOURCE.test(f.path)) ev.signals.push(...importSignals(f.path, text));
      parts.push(ev);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));
  return mergeEvidence(...parts);
}

function notebookSource(text: string): string {
  try {
    const nb = JSON.parse(text);
    return (nb.cells ?? []).filter((c: any) => c.cell_type === 'code').map((c: any) => Array.isArray(c.source) ? c.source.join('') : String(c.source ?? '')).join('\n');
  } catch { return text; }
}

// import openai / from anthropic import / require('openai') / import ... from '@anthropic-ai/sdk'
function importSignals(path: string, text: string) {
  const names = new Set<string>();
  for (const m of text.matchAll(/^\s*(?:from|import)\s+([A-Za-z_][\w]*)/gm)) names.add(m[1]);
  for (const m of text.matchAll(/(?:from\s+|require\(\s*|import\s*\(\s*)["'](@?[\w.-]+(?:\/[\w.-]+)?)["']/g)) names.add(m[1]);
  if (!names.size) return [];
  // Reuse the manifest tables by building a tiny synthetic manifest for the right ecosystem.
  let found: ReturnType<typeof scanManifest> = [];
  if (/\.(py|ipynb)$/.test(path)) found = scanManifest('requirements.txt', [...names].map((n) => n.replace(/_/g, '-')).join('\n'));
  else if (/\.(ts|tsx|js|mjs|cjs)$/.test(path)) found = scanManifest('package.json', JSON.stringify({ dependencies: Object.fromEntries([...names].map((n) => [n, '*'])) }));
  return found.map((s) => ({ ...s, location: path }));
}
