import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, resolve, normalize, sep } from 'node:path';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { config } from '../config.js';

/** Object storage for evidence packs, import payloads and audit anchors (S3-compatible or a mounted volume). */
export interface ObjectStore {
  put(key: string, body: Buffer | string, contentType: string, opts?: { retainDays?: number }): Promise<string>;
  get(key: string): Promise<Buffer>;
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

class S3Store implements ObjectStore {
  private readonly s3: S3Client;
  constructor(private readonly bucket: string) {
    const cfg = config();
    this.s3 = new S3Client({ region: cfg.S3_REGION, endpoint: cfg.S3_ENDPOINT, forcePathStyle: cfg.S3_FORCE_PATH_STYLE });
  }
  async put(key: string, body: Buffer | string, contentType: string, opts: { retainDays?: number } = {}): Promise<string> {
    await this.s3.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, ServerSideEncryption: 'AES256',
      ...(opts.retainDays ? { ObjectLockMode: 'COMPLIANCE', ObjectLockRetainUntilDate: new Date(Date.now() + opts.retainDays * 86400000) } : {})
    }));
    return `s3://${this.bucket}/${key}`;
  }
  async get(ref: string): Promise<Buffer> {
    let key = ref;
    if (ref.startsWith('s3://')) {
      const prefix = `s3://${this.bucket}/`;
      if (!ref.startsWith(prefix)) throw new Error('Object reference points to a different bucket');
      key = ref.slice(prefix.length);
    }
    const r = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from(await r.Body!.transformToByteArray());
  }
}

let store: ObjectStore | undefined;
export function objectStore(): ObjectStore {
  if (!store) {
    const cfg = config();
    if (cfg.STORAGE_DRIVER === 's3') {
      if (!cfg.S3_BUCKET) throw new Error('S3_BUCKET is required when STORAGE_DRIVER=s3');
      store = new S3Store(cfg.S3_BUCKET);
    } else {
      store = new LocalStore(cfg.STORAGE_LOCAL_DIR);
    }
  }
  return store;
}
export const setObjectStoreForTests = (s: ObjectStore) => { store = s; };
