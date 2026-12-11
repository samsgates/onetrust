import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve, normalize } from 'node:path';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { config } from '../config.js';

/** Object storage for evidence packs, import payloads and audit anchors (S3-compatible or a mounted volume). */
export interface ObjectStore {
  put(key: string, body: Buffer | string, contentType: string, opts?: { retainDays?: number }): Promise<string>;
  get(key: string): Promise<Buffer>;
}

class LocalStore implements ObjectStore {
  constructor(private readonly root: string) {}
  private path(key: string) {
    const p = normalize(resolve(this.root, key));
    if (!p.startsWith(resolve(this.root))) throw new Error('Invalid object key');
    return p;
  }
  async put(key: string, body: Buffer | string): Promise<string> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, body, { flag: 'wx' }).catch(async (e) => { if (e.code === 'EEXIST') await writeFile(p, body); else throw e; });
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
    // Accept the s3://bucket/key reference returned by put() as well as a bare key.
    const key = ref.startsWith(`s3://${this.bucket}/`) ? ref.slice(`s3://${this.bucket}/`.length) : ref;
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
