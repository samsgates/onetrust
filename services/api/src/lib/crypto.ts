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
  // Hash both sides to fixed 32-byte digests so timing never leaks secret length.
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb) && Buffer.byteLength(a) === Buffer.byteLength(b);
}

// Password hashing: scrypt N=2^15, r=8, p=1, 64-byte key. Format: scrypt$N$r$p$salt$hash
const N = 32768, R = 8, P = 1;
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64, { N, r: R, p: P, maxmem: 128 * N * R * 2 });
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6) return false;
  const [alg, nStr, rStr, pStr, salt, hash] = parts;
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const n = Number(nStr), r = Number(rStr), p = Number(pStr);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  if (n < 1024 || n > 1_048_576 || (n & (n - 1)) !== 0 || r < 1 || r > 64 || p < 1 || p > 16) return false;
  const expected = Buffer.from(hash, 'base64');
  if (expected.length < 32 || expected.length > 128) return false;
  const key = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, {
    N: n, r, p, maxmem: 128 * n * r * 2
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
  encrypt(plain: string, aad?: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: 16 });
    if (aad) c.setAAD(Buffer.from(aad, 'utf8'));
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), ct.toString('base64url')].join('.');
  }
  decrypt(token: string, aad?: string): string {
    const parts = token.split('.');
    if (parts.length !== 4) throw new Error('Malformed ciphertext');
    const [v, iv, tag, ct] = parts;
    if (v !== 'v1') throw new Error('Unsupported ciphertext version');
    const ivBuf = Buffer.from(iv, 'base64url');
    const tagBuf = Buffer.from(tag, 'base64url');
    if (ivBuf.length !== 12 || tagBuf.length !== 16) throw new Error('Malformed ciphertext parameters');
    const d = createDecipheriv('aes-256-gcm', this.key, ivBuf, { authTagLength: 16 });
    if (aad) d.setAAD(Buffer.from(aad, 'utf8'));
    d.setAuthTag(tagBuf);
    return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
  }
}

/**
 * Produce a safe, non-reversible preview hint of a secret for UI display (never leaks the secret).
 * Handles plain API keys, AWS AKIA:secret pairs, and Google service account JSON blobs.
 */
export function maskSecret(raw: string): string {
  const s = raw.trim();
  if (!s) return '••••';
  if (s.startsWith('{')) {
    try {
      const obj = JSON.parse(s) as Record<string, unknown>;
      if (typeof obj.client_email === 'string' && obj.client_email.includes('@')) {
        const [local, domain] = obj.client_email.split('@');
        return `sa:${local.slice(0, 6)}…@${domain.slice(0, 14)}`;
      }
      if (typeof obj.access_key_id === 'string' && obj.access_key_id.length >= 6) {
        return `${obj.access_key_id.slice(0, 4)}…${obj.access_key_id.slice(-4)}`;
      }
      return 'json:••••';
    } catch {
      return '••••';
    }
  }
  if (s.includes(':') && /^(AKIA|ASIA|AROA)[A-Z0-9]{12,}:/.test(s)) {
    const id = s.split(':')[0];
    return `${id.slice(0, 4)}…${id.slice(-4)}`;
  }
  if (s.length <= 8) return `${s.slice(0, 2)}••••`;
  if (s.length <= 14) return `${s.slice(0, 3)}…${s.slice(-2)}`;
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

// Ed25519 signing for policy bundles and evidence packs.
export class Signer {
  readonly publicKeyPem: string;
  private readonly key: KeyObject;
  constructor(privatePem: string | undefined, readonly keyId: string, allowEphemeral: boolean) {
    if (privatePem) {
      this.key = createPrivateKey(privatePem.replace(/\\n/g, '\n'));
      if (this.key.asymmetricKeyType !== 'ed25519') throw new Error('Signing key must be an Ed25519 private key');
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
