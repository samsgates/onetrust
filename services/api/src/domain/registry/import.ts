import type { Db } from '../../db/pool.js';
import { one } from '../../db/pool.js';
import { objectStoreForTenant } from '../../services/storage.js';
import { uuidv7 } from '../../lib/uuid.js';
import type { Actor } from '../../services/audit.js';
import { agentInput, createAgent, updateAgent, CATEGORIES, slugify } from './service.js';

const split = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v.trim() ? v.split(/[;|]/).map((s) => s.trim()).filter(Boolean) : undefined);
const num = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number(v));

/**
 * Map one CSV/JSON row (our export format, or common columns from other inventories:
 * Credo AI, Collibra, ServiceNow AI Control Tower exports) to an agent input.
 */
export async function mapRow(db: Db, row: Record<string, any>) {
  const pick = (...keys: string[]) => { for (const k of keys) if (row[k] !== undefined && row[k] !== '') return row[k]; return undefined; };
  const bu = pick('business_unit', 'bu', 'department', 'u_business_unit');
  const buRow = bu ? await one(db, `SELECT bu_id FROM business_unit WHERE key = $1 OR lower(name) = lower($1)`, [String(bu)]) : undefined;
  const personBy = async (email?: unknown) => (email ? (await one(db, `SELECT person_id FROM person WHERE lower(email) = lower($1)`, [String(email)]))?.person_id : undefined);
  let category = String(pick('category', 'agent_category', 'type') ?? 'TASK').toUpperCase();
  if (!(CATEGORIES as readonly string[]).includes(category)) category = 'TASK';
  return agentInput.parse({
    name: String(pick('name', 'agent_name', 'display_name') ?? ''),
    slug: pick('slug') ? String(pick('slug')) : undefined,
    purpose: pick('purpose', 'intended_use', 'short_description') ?? '',
    description: pick('description') ?? '',
    category,
    platform: String(pick('platform', 'source_platform', 'vendor') ?? 'custom').toLowerCase().replace(/\s+/g, '_'),
    bu_id: buRow?.bu_id ?? null,
    cost_centre: pick('cost_centre', 'cost_center') ?? null,
    owner_id: (await personBy(pick('owner_email', 'owner', 'business_owner'))) ?? null,
    tech_owner_id: (await personBy(pick('tech_owner_email', 'technical_owner'))) ?? null,
    autonomy_level: num(pick('autonomy_level', 'autonomy')),
    risk_tier: num(pick('risk_tier', 'tier')),
    integration_depth: pick('integration_depth'),
    data_classes: split(pick('data_classes', 'data_classification')),
    tools: split(pick('tools')),
    models: split(pick('models', 'model')),
    user_population: pick('user_population') ?? null,
    platform_links: pick('platform_agent_id') ? [{ platform: String(pick('platform') ?? 'custom').toLowerCase(), platform_agent_id: String(pick('platform_agent_id')) }] : undefined
  });
}

export interface ImportResult { created: number; updated: number; failed: number; errors: { row: number; message: string }[] }

export async function importAgents(db: Db, tenantId: string, rows: Record<string, any>[], mode: 'create' | 'upsert', actor: Actor, offset = 0, allowedBus: string[] | null = null): Promise<ImportResult> {
  const res: ImportResult = { created: 0, updated: 0, failed: 0, errors: [] };
  for (let i = 0; i < rows.length; i++) {
    await db.query('SAVEPOINT row_import');
    try {
      const input = await mapRow(db, rows[i]);
      if (allowedBus !== null && (!input.bu_id || !allowedBus.includes(input.bu_id))) {
        throw new Error('Business unit is outside your scope');
      }
      const existing = await one(db, `SELECT agent_id, bu_id FROM agent WHERE slug = $1`, [input.slug ?? slugify(input.name)]);
      if (existing && mode === 'upsert') {
        if (allowedBus !== null && (!existing.bu_id || !allowedBus.includes(existing.bu_id))) {
          throw new Error('Existing agent belongs to a business unit outside your scope');
        }
        const { platform_links: _l, slug: _s, ...patch } = input;
        await updateAgent(db, tenantId, existing.agent_id, patch, actor);
        res.updated++;
      } else {
        await createAgent(db, tenantId, input, actor, input.owner_id ? 'Intake' : 'Discovered');
        res.created++;
      }
      await db.query('RELEASE SAVEPOINT row_import');
    } catch (e: any) {
      await db.query('ROLLBACK TO SAVEPOINT row_import');
      res.failed++;
      if (res.errors.length < 1000) res.errors.push({ row: offset + i + 1, message: e.issues ? e.issues.map((x: any) => `${x.path.join('.')}: ${x.message}`).join('; ') : e.message });
    }
  }
  return res;
}

export async function storeImportPayload(tenantId: string, rows: unknown[], db?: Db): Promise<string> {
  const key = `${tenantId}/imports/${uuidv7()}.json`;
  const store = await objectStoreForTenant(tenantId, db);
  return store.put(key, JSON.stringify(rows), 'application/json');
}
