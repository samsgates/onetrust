import { config } from '../config.js';
import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey,
  randomBytes, scrypt as scryptCb, sign, timingSafeEqual, verify, generateKeyPairSync, type KeyObject
} from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const hmacSha256 = (key: string | Buffer, data: string): string =>
  createHmac('sha256', key).update(data).digest('hex');
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url');

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

// Password hashing: scrypt N=2^15, r=8, p=1, 64-byte key. Format: scrypt$N$r$p$salt$hash
const N = 32768, R = 8, P = 1;
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64, { N, r: R, p: P, maxmem: 128 * N * R * 2 });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, r, p, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const key = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: 128 * Number(n) * Number(r) * 2
  });
  return timingSafeEqual(key, expected);
}

// Field-level encryption, AES-256-GCM. Output: v1.<iv>.<tag>.<ciphertext> (base64url).
export class FieldCipher {
  private readonly key: Buffer;
  private static shared?: FieldCipher;
  /** Cipher for the configured DATA_ENCRYPTION_KEY (envelope key from the tenant KMS in production). */
  static fromConfig(): FieldCipher {
    if (!FieldCipher.shared) FieldCipher.shared = new FieldCipher(config().DATA_ENCRYPTION_KEY);
    return FieldCipher.shared;
  }
  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, 'base64');
    if (this.key.length !== 32) throw new Error('DATA_ENCRYPTION_KEY must decode to 32 bytes');
  }
  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
  }
  decrypt(token: string): string {
    const [v, iv, tag, ct] = token.split('.');
    if (v !== 'v1') throw new Error('Unsupported ciphertext version');
    const d = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  }
}

// Ed25519 signing for policy bundles and evidence packs.
export class Signer {
  readonly publicKeyPem: string;
  private readonly key: KeyObject;
  constructor(privatePem: string | undefined, readonly keyId: string, allowEphemeral: boolean) {
    if (privatePem) {
      this.key = createPrivateKey(privatePem.replace(/\\n/g, '\n'));
    } else if (allowEphemeral) {
      this.key = generateKeyPairSync('ed25519').privateKey;
    } else {
      throw new Error('Signing key is not configured');
    }
    this.publicKeyPem = createPublicKey(this.key).export({ type: 'spki', format: 'pem' }).toString();
  }
  sign(data: Buffer | string): string {
    return sign(null, Buffer.isBuffer(data) ? data : Buffer.from(data), this.key).toString('base64');
  }
  static verify(publicPem: string, data: Buffer | string, signature: string): boolean {
    return verify(null, Buffer.isBuffer(data) ? data : Buffer.from(data), createPublicKey(publicPem), Buffer.from(signature, 'base64'));
  }
}
