import type { Adapter, AdapterContext, DiscoveredAgent } from '../types.js';
import { ConnectorHttpError } from '../http.js';
import { brand } from '../../../brand.js';
import { pickFiles, scanRepoFiles, type RepoFile } from '../../discovery/shadow/repo-scan.js';
import { shadowFinding } from '../../discovery/shadow/finding.js';

/**
 * Shadow AI in code (FR-DSC-06): read each repository in a GitHub organisation or GitLab group and
 * report code that calls models or runs an agent framework, and AI keys committed to it. Findings go
 * to the discovery review queue; nothing is registered without a person deciding.
 *
 * Budget: at most max_repos repositories and max_files files a repository, read through the
 * hosting API (no clone). Secrets are fingerprinted and never stored.
 */

const intIn = (v: unknown, def: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? Math.min(Math.floor(n), max) : def;
};
function nameFilter(ctx: AdapterContext): RegExp | null {
  const f = String(ctx.config.repo_filter ?? '').trim();
  if (!f) return null;
  if (f.length > 200) throw new Error('repo_filter is too long');
  return new RegExp(f, 'i');
}
const truthy = (v: unknown) => v === true || v === 'true' || v === '1';

const codeConfig = [
  { key: 'max_repos', label: 'Most repositories to scan a run', required: false, example: '300' },
  { key: 'max_files', label: 'Most files to read a repository', required: false, example: '80' },
  { key: 'repo_filter', label: 'Only repositories whose name matches (regular expression)', required: false, example: '^(svc|app)-' },
  { key: 'include_archived', label: 'Include archived repositories', required: false, example: 'false' },
  { key: 'include_forks', label: 'Include forks', required: false, example: 'false' }
];

async function scanRepos<R>(ctx: AdapterContext, repos: R[], one: (r: R) => Promise<DiscoveredAgent | null>, onAuthError: (e: unknown) => boolean): Promise<DiscoveredAgent[]> {
  const out: DiscoveredAgent[] = [];
  for (const r of repos) {
    try {
      const f = await one(r);
      if (f) out.push(f);
    } catch (e) {
      // A bad token or missing scope fails the run loudly; an empty or unreadable repository is skipped.
      if (onAuthError(e)) throw e;
    }
  }
  return out;
}
const isAuthError = (e: unknown) => e instanceof ConnectorHttpError && (e.status === 401);

// --- GitHub ---------------------------------------------------------------------------------------

function ghBase(ctx: AdapterContext) { return String(ctx.config.base_url ?? 'https://api.github.com').replace(/\/+$/, ''); }
async function ghHeaders(ctx: AdapterContext) {
  const c = await ctx.credential();
  return { authorization: `Bearer ${c.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
}
function ghOwner(ctx: AdapterContext) {
  const o = String(ctx.config.org ?? '').trim();
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(o)) throw new Error('Invalid org: use the GitHub organisation or user login');
  return o;
}

export const github: Adapter = {
  kind: 'github', title: 'GitHub repository scanning', vendor: 'GitHub', category: 'code', maturity: 'preview', functions: ['discover'],
  scopes: { read: ['Fine-grained token: Contents (read), Metadata (read)', 'or classic token: repo'], act: [] },
  configFields: [
    { key: 'org', label: 'Organisation or user login', required: true, example: 'acme' },
    { key: 'owner_type', label: 'Owner type (org or user)', required: false, example: 'org' },
    { key: 'base_url', label: 'API URL (GitHub Enterprise Server)', required: false, example: 'https://github.acme.com/api/v3' },
    ...codeConfig
  ],
  async test(ctx) {
    const h = await ghHeaders(ctx);
    const owner = ghOwner(ctx);
    const path = ctx.config.owner_type === 'user' ? `users/${owner}` : `orgs/${owner}`;
    const j: any = await ctx.http.json(`${ghBase(ctx)}/${path}`, { headers: h });
    return { ok: true, detail: `Can read ${j.login ?? owner} (${j.public_repos ?? 0} public, ${j.total_private_repos ?? 'unknown'} private repositories)` };
  },
  async discover(ctx) {
    const h = await ghHeaders(ctx);
    const base = ghBase(ctx);
    const owner = ghOwner(ctx);
    const maxRepos = intIn(ctx.config.max_repos, 300, 1, 5000);
    const maxFiles = intIn(ctx.config.max_files, 80, 5, 500);
    const filter = nameFilter(ctx);
    const listPath = ctx.config.owner_type === 'user' ? `users/${owner}/repos?type=owner` : `orgs/${owner}/repos?type=all`;
    const repos: any[] = [];
    for (let page = 1; page <= 100 && repos.length < maxRepos; page++) {
      const batch: any[] = await ctx.http.json(`${base}/${listPath}&per_page=100&page=${page}&sort=pushed`, { headers: h });
      for (const r of batch) {
        if ((r.archived && !truthy(ctx.config.include_archived)) || (r.fork && !truthy(ctx.config.include_forks)) || (filter && !filter.test(r.name)) || !r.default_branch) continue;
        repos.push(r);
      }
      if (batch.length < 100) break;
    }
    return scanRepos(ctx, repos.slice(0, maxRepos), async (r) => {
      const full = String(r.full_name);
      const repoPath = full.split('/').map(encodeURIComponent).join('/');
      const tree: any = await ctx.http.json(`${base}/repos/${repoPath}/git/trees/${encodeURIComponent(r.default_branch)}?recursive=1`, { headers: h, retries: 1 });
      const files: RepoFile[] = (tree.tree ?? []).filter((t: any) => t.type === 'blob').map((t: any) => ({ path: t.path, size: t.size, ref: t.sha }));
      const evidence = await scanRepoFiles(pickFiles(files, maxFiles), async (f) => {
        const b: any = await ctx.http.json(`${base}/repos/${repoPath}/git/blobs/${encodeURIComponent(f.ref)}`, { headers: h, retries: 1 });
        return b.encoding === 'base64' ? Buffer.from(String(b.content ?? ''), 'base64').toString('utf8') : String(b.content ?? '');
      }, brand.manifestApiVersion);
      return shadowFinding({ platform: 'github', id: String(r.id), name: full, description: r.description ?? '', source: 'code', kind: 'repository', location: `${full}@${r.default_branch}`, url: r.html_url, evidence });
    }, isAuthError);
  }
};

// --- GitLab ---------------------------------------------------------------------------------------

function glBase(ctx: AdapterContext) { return `${String(ctx.config.base_url ?? 'https://gitlab.com').replace(/\/+$/, '')}/api/v4`; }
async function glHeaders(ctx: AdapterContext) {
  const c = await ctx.credential();
  return { 'private-token': c.token };
}
function glGroup(ctx: AdapterContext) {
  const g = String(ctx.config.group ?? '').trim();
  if (!g || g.length > 255 || !/^[A-Za-z0-9_.\-/]+$/.test(g)) throw new Error('Invalid group: use the group id or full path, such as acme/platform');
  return encodeURIComponent(g);
}

export const gitlab: Adapter = {
  kind: 'gitlab', title: 'GitLab repository scanning', vendor: 'GitLab', category: 'code', maturity: 'preview', functions: ['discover'],
  scopes: { read: ['read_api', 'read_repository'], act: [] },
  configFields: [
    { key: 'group', label: 'Group id or full path (subgroups included)', required: true, example: 'acme/platform' },
    { key: 'base_url', label: 'GitLab URL (self-managed)', required: false, example: 'https://gitlab.acme.com' },
    ...codeConfig
  ],
  async test(ctx) {
    const j: any = await ctx.http.json(`${glBase(ctx)}/groups/${glGroup(ctx)}?with_projects=false`, { headers: await glHeaders(ctx) });
    return { ok: true, detail: `Can read group ${j.full_path ?? j.name}` };
  },
  async discover(ctx) {
    const h = await glHeaders(ctx);
    const base = glBase(ctx);
    const maxRepos = intIn(ctx.config.max_repos, 300, 1, 5000);
    const maxFiles = intIn(ctx.config.max_files, 80, 5, 500);
    const filter = nameFilter(ctx);
    const archived = truthy(ctx.config.include_archived) ? '' : '&archived=false';
    const projects: any[] = [];
    for (let page = 1; page <= 100 && projects.length < maxRepos; page++) {
      const batch: any[] = await ctx.http.json(`${base}/groups/${glGroup(ctx)}/projects?include_subgroups=true&per_page=100&page=${page}&order_by=last_activity_at${archived}`, { headers: h });
      for (const p of batch) {
        if ((p.forked_from_project && !truthy(ctx.config.include_forks)) || (filter && !filter.test(p.path)) || !p.default_branch) continue;
        projects.push(p);
      }
      if (batch.length < 100) break;
    }
    return scanRepos(ctx, projects.slice(0, maxRepos), async (p) => {
      const id = encodeURIComponent(String(p.id));
      const files: RepoFile[] = [];
      for (let page = 1; page <= 50; page++) {
        const batch: any[] = await ctx.http.json(`${base}/projects/${id}/repository/tree?recursive=true&per_page=100&page=${page}&ref=${encodeURIComponent(p.default_branch)}`, { headers: h, retries: 1 });
        for (const t of batch) if (t.type === 'blob') files.push({ path: t.path, ref: t.id });
        if (batch.length < 100) break;
      }
      const evidence = await scanRepoFiles(pickFiles(files, maxFiles), (f) => ctx.http.text(`${base}/projects/${id}/repository/blobs/${encodeURIComponent(f.ref)}/raw`, { headers: h }), brand.manifestApiVersion);
      return shadowFinding({ platform: 'gitlab', id: String(p.id), name: p.path_with_namespace, description: p.description ?? '', source: 'code', kind: 'repository', location: `${p.path_with_namespace}@${p.default_branch}`, url: p.web_url, evidence });
    }, isAuthError);
  }
};
