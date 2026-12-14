import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, resolve, normalize, sep } from 'node:path';
import { S3Client, PutObjectCommand, GetObjectCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
import { config } from '../config.js';
import { one, withTenant, type Db } from '../db/pool.js';
import { FieldCipher } from '../lib/crypto.js';

/** Object storage for evidence packs, import payloads and audit anchors (local volume or tenant-configured S3). */
export interface ObjectStore {
  put(key: string, body: Buffer | string, contentType: string, opts?: { retainDays?: number }): Promise<string>;
  get(key: string): Promise<Buffer>;
}

export interface S3StoreConfig {
  bucket: string;
  region: string;
  endpoint?: string | null;
  forcePathStyle?: boolean;
  keyPrefix?: string | null;
  objectLockEnabled?: boolean;
  accessKeyId?: string | null;
  secretAccessKey?: string | null;
}

export interface TenantStorageRow {
  tenant_id: string;
  driver: 'local' | 's3';
  provider: string;
  bucket: string | null;
  region: string;
  endpoint: string | null;
  force_path_style: boolean;
  key_prefix: string | null;
  object_lock_enabled: boolean;
  access_key_id_enc: string | null;
  secret_access_key_enc: string | null;
  access_key_hint: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

class LocalStore implements ObjectStore {
  private readonly rootDir: string;
  constructor(root: string) { this.rootDir = resolve(root); }
  private path(key: string) {
    if (!key || key.includes('\0')) throw new Error('Invalid object key');
    const p = normalize(resolve(this.rootDir, key));
    if (!p.startsWith(this.rootDir + sep)) throw new Error('Invalid object key');
    return p;
  }
  async put(key: string, body: Buffer | string, _contentType: string, opts: { retainDays?: number } = {}): Promise<string> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    if (opts.retainDays) {
      // WORM semantics for retained objects: do not silently overwrite existing files.
      await writeFile(p, body, { flag: 'wx' });
      return `file://${key}`;
    }
    const tmp = `${p}.tmp.${randomBytes(6).toString('hex')}`;
    await writeFile(tmp, body, { flag: 'wx' });
    await rename(tmp, p);
    return `file://${key}`;
  }
  async get(key: string): Promise<Buffer> { return readFile(this.path(key.replace(/^file:\/\//, ''))); }
}

function buildS3Client(cfg: S3StoreConfig): S3Client {
  return new S3Client({
    region: cfg.region || 'us-east-1',
    endpoint: cfg.endpoint || undefined,
    forcePathStyle: Boolean(cfg.forcePathStyle),
    ...(cfg.accessKeyId && cfg.secretAccessKey
      ? { credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey } }
      : {})
  });
}

class S3Store implements ObjectStore {
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly objectLockEnabled: boolean;
  private readonly useSseAes256: boolean;

  constructor(cfg: S3StoreConfig) {
    this.bucket = cfg.bucket;
    this.prefix = (cfg.keyPrefix ?? '').trim().replace(/^\/+|\/+$/g, '');
    this.objectLockEnabled = Boolean(cfg.objectLockEnabled);
    // Standard AWS S3 supports AES256 SSE unconditionally; custom endpoints (e.g. local MinIO without KMS) may reject SSE headers.
    this.useSseAes256 = !cfg.endpoint;
    this.s3 = buildS3Client(cfg);
  }

  private fullKey(key: string): string {
    const clean = key.replace(/^\/+/, '');
    return this.prefix ? `${this.prefix}/${clean}` : clean;
  }

  async put(key: string, body: Buffer | string, contentType: string, opts: { retainDays?: number } = {}): Promise<string> {
    const objKey = this.fullKey(key);
    await this.s3.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: objKey,
      Body: body,
      ContentType: contentType,
      ...(this.useSseAes256 ? { ServerSideEncryption: 'AES256' } : {}),
      ...(this.objectLockEnabled && opts.retainDays
        ? { ObjectLockMode: 'COMPLIANCE', ObjectLockRetainUntilDate: new Date(Date.now() + opts.retainDays * 86400000) }
        : {})
    }));
    return `s3://${this.bucket}/${objKey}`;
  }

  async get(ref: string): Promise<Buffer> {
    let key = ref;
    if (ref.startsWith('s3://')) {
      const prefix = `s3://${this.bucket}/`;
      if (!ref.startsWith(prefix)) throw new Error('Object reference points to a different bucket');
      key = ref.slice(prefix.length);
    } else {
      key = this.fullKey(ref);
    }
    const r = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await r.Body!.transformToByteArray());
  }

  destroy(): void {
    try { this.s3.destroy(); } catch { /* ignore */ }
  }
}

/**
 * Wraps an S3Store with a LocalStore read-fallback so objects created before a tenant switched
 * from local storage to S3 (file:// refs) remain readable seamlessly.
 */
class HybridStore implements ObjectStore {
  constructor(private readonly primary: S3Store, private readonly local: LocalStore) {}
  put(key: string, body: Buffer | string, contentType: string, opts?: { retainDays?: number }): Promise<string> {
    return this.primary.put(key, body, contentType, opts);
  }
  get(ref: string): Promise<Buffer> {
    if (ref.startsWith('file://')) return this.local.get(ref);
    return this.primary.get(ref);
  }
  destroy(): void {
    this.primary.destroy();
  }
}

let testOverride: ObjectStore | undefined;
let localSingleton: LocalStore | undefined;
function localStore(): LocalStore {
  if (!localSingleton) localSingleton = new LocalStore(config().STORAGE_LOCAL_DIR);
  return localSingleton;
}

const TENANT_STORE_TTL_MS = 60_000;
const tenantStores = new Map<string, { store: ObjectStore; destroy?: () => void; at: number }>();

export function invalidateTenantStore(tenantId?: string): void {
  if (!tenantId) {
    for (const v of tenantStores.values()) v.destroy?.();
    tenantStores.clear();
    return;
  }
  const hit = tenantStores.get(tenantId);
  if (hit) {
    hit.destroy?.();
    tenantStores.delete(tenantId);
  }
}

export async function loadTenantStorage(db: Db, tenantId: string): Promise<TenantStorageRow> {
  const row = await one(db, `SELECT * FROM tenant_storage_config WHERE tenant_id = $1`, [tenantId]);
  if (row) return row as TenantStorageRow;
  return {
    tenant_id: tenantId,
    driver: 'local',
    provider: 'aws_s3',
    bucket: null,
    region: 'us-east-1',
    endpoint: null,
    force_path_style: false,
    key_prefix: null,
    object_lock_enabled: false,
    access_key_id_enc: null,
    secret_access_key_enc: null,
    access_key_hint: null,
    updated_by: null,
    updated_at: null
  };
}

/** Resolve the ObjectStore configured for one tenant (cached briefly; invalidated on Admin save). */
export async function objectStoreForTenant(tenantId: string, db?: Db): Promise<ObjectStore> {
  if (testOverride) return testOverride;
  const now = Date.now();
  const cached = tenantStores.get(tenantId);
  if (cached && now - cached.at < TENANT_STORE_TTL_MS) return cached.store;

  const row = db
    ? await loadTenantStorage(db, tenantId)
    : await withTenant(tenantId, (tx) => loadTenantStorage(tx, tenantId));

  let resolved: ObjectStore = localStore();
  let destroy: (() => void) | undefined;
  if (row.driver === 's3' && row.bucket) {
    const cipher = FieldCipher.fromConfig();
    const accessKeyId = row.access_key_id_enc
      ? cipher.decrypt(row.access_key_id_enc, `storage:${tenantId}:access_key_id`)
      : null;
    const secretAccessKey = row.secret_access_key_enc
      ? cipher.decrypt(row.secret_access_key_enc, `storage:${tenantId}:secret_access_key`)
      : null;
    const s3 = new S3Store({
      bucket: row.bucket,
      region: row.region || 'us-east-1',
      endpoint: row.endpoint,
      forcePathStyle: row.force_path_style,
      keyPrefix: row.key_prefix,
      objectLockEnabled: row.object_lock_enabled,
      accessKeyId,
      secretAccessKey
    });
    const hybrid = new HybridStore(s3, localStore());
    resolved = hybrid;
    destroy = () => hybrid.destroy();
  }
  if (cached) cached.destroy?.();
  if (tenantStores.size >= 500) invalidateTenantStore();
  tenantStores.set(tenantId, { store: resolved, destroy, at: now });
  return resolved;
}

/** Test connectivity and bucket access for an S3-compatible configuration (Admin -> Storage). */
export async function testS3Connection(cfg: S3StoreConfig): Promise<{ ok: boolean; bucket: string; region: string; endpoint: string | null; error?: string }> {
  const client = buildS3Client(cfg);
  try {
    await client.send(new HeadBucketCommand({ Bucket: cfg.bucket }), { abortSignal: AbortSignal.timeout(10_000) });
    return { ok: true, bucket: cfg.bucket, region: cfg.region || 'us-east-1', endpoint: cfg.endpoint ?? null };
  } catch (e: any) {
    const code = e?.$metadata?.httpStatusCode ? ` (HTTP ${e.$metadata.httpStatusCode})` : '';
    return {
      ok: false,
      bucket: cfg.bucket,
      region: cfg.region || 'us-east-1',
      endpoint: cfg.endpoint ?? null,
      error: `${e?.name || 'S3Error'}: ${e?.message || 'Unable to reach bucket'}${code}`
    };
  } finally {
    try { client.destroy(); } catch { /* ignore */ }
  }
}

/** Default local object store (or test override). Tenant-scoped operations should call objectStoreForTenant(). */
export function objectStore(): ObjectStore {
  return testOverride ?? localStore();
}

export const setObjectStoreForTests = (s: ObjectStore | undefined) => { testOverride = s; };
