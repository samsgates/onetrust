import { createHash, createHmac } from 'node:crypto';

/** AWS Signature Version 4 for JSON and query APIs (not S3), so connectors need no AWS SDK per service. */
export interface AwsCredentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string }

const hex = (d: string | Buffer) => createHash('sha256').update(d).digest('hex');
const hmac = (k: string | Buffer, d: string) => createHmac('sha256', k).update(d).digest();
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function signAws(req: { method: string; url: string; headers?: Record<string, string>; body?: string; region: string; service: string; credentials: AwsCredentials; now?: Date }): Record<string, string> {
  const u = new URL(req.url);
  const now = req.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = { ...(req.headers ?? {}), host: u.host, 'x-amz-date': amzDate };
  if (req.credentials.sessionToken) headers['x-amz-security-token'] = req.credentials.sessionToken;
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const signed = Object.keys(lower).sort();
  // Non-S3 services: each path segment is encoded once more on top of the URL's own encoding.
  const path = u.pathname.split('/').map((s) => rfc3986(decodeURIComponentSafe(s))).map(rfc3986).join('/') || '/';
  const query = [...u.searchParams.entries()].map(([k, v]) => [rfc3986(k), rfc3986(v)]).sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('&');
  const canonical = [req.method.toUpperCase(), path, query, signed.map((k) => `${k}:${lower[k]}\n`).join(''), signed.join(';'), hex(req.body ?? '')].join('\n');
  const scope = `${day}/${req.region}/${req.service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, hex(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${req.credentials.secretAccessKey}`, day), req.region), req.service), 'aws4_request');
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${req.credentials.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}` };
}

function decodeURIComponentSafe(s: string) { try { return decodeURIComponent(s); } catch { return s; } }
