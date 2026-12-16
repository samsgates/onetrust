import { lookup } from 'node:dns/promises';
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { Agent, fetch as undiciFetch } from 'undici';
import { isIP } from 'node:net';
import { badRequest } from './errors.js';

const BLOCKED_HOSTS = new Set(['localhost', 'localhost.localdomain', 'metadata.google.internal', 'metadata']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.svc', '.svc.cluster.local'];

/** Returns true if the IPv4 or IPv6 address is loopback, private, link-local, CGNAT, ULA, or unspecified. */
export function isPrivateOrReservedIp(raw: string): boolean {
  const ip = raw.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ver = isIP(ip);
  if (ver === 4) return isPrivateIpv4(ip);
  if (ver === 6) return isPrivateIpv6(ip);
  return true; // fail closed on unparseable IP
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1 or ::ffff:7f00:1
  if (ip === '::' || ip === '::1') return true;
  const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4Mapped) return isPrivateIpv4(v4Mapped[1]);
  const v4HexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (v4HexMapped) {
    const hi = parseInt(v4HexMapped[1], 16);
    const lo = parseInt(v4HexMapped[2], 16);
    return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  // Expand leading hextet for prefix checks
  const first = ip.split(':')[0];
  if (!first) return true; // starts with :: (loopback, unspecified, v4-compat, etc.)
  const h0 = parseInt(first, 16);
  if (Number.isNaN(h0)) return true;
  if ((h0 & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
  if ((h0 & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
  if ((h0 & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
  if (ip.startsWith('64:ff9b:')) return true; // NAT64 well-known prefix
  return false;
}

export interface OutboundUrlOptions {
  requireHttps?: boolean;
  allowPrivate?: boolean;
  allowInternalDomains?: boolean;
  resolveDns?: boolean;
  allowedHosts?: Set<string>;
}

/**
 * Validates that an outbound URL is safe against SSRF (scheme, credentials, hostname,
 * IP literals, and optional DNS resolution against private/loopback/IMDS ranges).
 */
export async function assertSafeOutboundUrl(rawUrl: string, opts: OutboundUrlOptions = {}): Promise<URL> {
  let u: URL;
  try { u = new URL(rawUrl); } catch { throw badRequest('Invalid URL'); }
  const allowPrivate = opts.allowPrivate ?? (process.env.ALLOW_PRIVATE_OUTBOUND_URLS === 'true');
  const requireHttps = opts.requireHttps ?? true;

  if (requireHttps) {
    if (u.protocol !== 'https:') throw badRequest('URL must use https://');
  } else if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw badRequest('URL must use http:// or https://');
  }
  if (u.username || u.password) throw badRequest('URL must not contain embedded credentials');

  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw badRequest('URL host is required');
  if (opts.allowedHosts && !opts.allowedHosts.has(host)) {
    throw badRequest(`URL host '${host}' is not allowed`);
  }

  if (!allowPrivate) {
    const blockedSuffixes = opts.allowInternalDomains ? ['.localhost', '.local'] : BLOCKED_SUFFIXES;
    if (BLOCKED_HOSTS.has(host) || blockedSuffixes.some((s) => host.endsWith(s))) {
      throw badRequest('URL must not target a local or private host');
    }
    const bare = host.replace(/^\[|\]$/g, '');
    if (isIP(bare) !== 0) {
      if (isPrivateOrReservedIp(bare)) throw badRequest('URL must not target a private or reserved IP address');
    } else {
      // Reject single-label internal hostnames (e.g. "vault", "api", "openfga") and numeric IPv4 aliases
      if (!host.includes('.') || /^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
        throw badRequest('URL must use a public fully-qualified domain name');
      }
      if (opts.resolveDns) {
        let addrs: { address: string }[];
        try {
          addrs = await lookup(host, { all: true, verbatim: true });
        } catch {
          throw badRequest(`Could not resolve outbound host '${host}'`);
        }
        if (addrs.length === 0) throw badRequest(`Could not resolve outbound host '${host}'`);
        for (const a of addrs) {
          if (isPrivateOrReservedIp(a.address)) {
            throw badRequest('URL resolves to a private or reserved IP address');
          }
        }
      }
    }
  }
  return u;
}

/** Synchronous syntax + static host/IP SSRF guard for schema/registration checks. */
export function assertSafeOutboundUrlSync(rawUrl: string, opts: Omit<OutboundUrlOptions, 'resolveDns'> = {}): URL {
  let u: URL;
  try { u = new URL(rawUrl); } catch { throw badRequest('Invalid URL'); }
  const allowPrivate = opts.allowPrivate ?? (process.env.ALLOW_PRIVATE_OUTBOUND_URLS === 'true');
  const requireHttps = opts.requireHttps ?? true;

  if (requireHttps) {
    if (u.protocol !== 'https:') throw badRequest('URL must use https://');
  } else if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw badRequest('URL must use http:// or https://');
  }
  if (u.username || u.password) throw badRequest('URL must not contain embedded credentials');

  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw badRequest('URL host is required');
  if (opts.allowedHosts && !opts.allowedHosts.has(host)) {
    throw badRequest(`URL host '${host}' is not allowed`);
  }
  if (!allowPrivate) {
    const blockedSuffixes = opts.allowInternalDomains ? ['.localhost', '.local'] : BLOCKED_SUFFIXES;
    if (BLOCKED_HOSTS.has(host) || blockedSuffixes.some((s) => host.endsWith(s))) {
      throw badRequest('URL must not target a local or private host');
    }
    const bare = host.replace(/^\[|\]$/g, '');
    if (isIP(bare) !== 0) {
      if (isPrivateOrReservedIp(bare)) throw badRequest('URL must not target a private or reserved IP address');
    } else if (!host.includes('.') || /^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) {
      throw badRequest('URL must use a public fully-qualified domain name');
    }
  }
  return u;
}

// ---------- connect-time guard (DNS rebinding) ----------
// assertSafeOutboundUrl({ resolveDns: true }) checks the addresses a host resolves to, but fetch
// resolves the name again when it connects; a hostile DNS server can answer with a public address
// the first time and 169.254.169.254 or 10.x the second. safeFetch connects through an agent whose
// lookup re-applies the same check to the address it actually dials.

let guardedAgent: Agent | undefined;

function guardedLookup(hostname: string, options: LookupOptions, cb: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void): void {
  dnsLookup(hostname, { ...options, all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err, '');
    const list = addrs as LookupAddress[];
    if (process.env.ALLOW_PRIVATE_OUTBOUND_URLS !== 'true') {
      const bad = list.find((a) => isPrivateOrReservedIp(a.address));
      if (bad) return cb(Object.assign(new Error(`Outbound host '${hostname}' resolved to a private or reserved address`), { code: 'EPRIVATEADDR' }), '');
    }
    if (list.length === 0) return cb(Object.assign(new Error(`Could not resolve outbound host '${hostname}'`), { code: 'ENOTFOUND' }), '');
    if (options.all) return cb(null, list);
    return cb(null, list[0].address, list[0].family);
  });
}

export function outboundAgent(): Agent {
  return (guardedAgent ??= new Agent({ connect: { lookup: guardedLookup as any } }));
}

/** fetch for tenant-supplied URLs: checks the URL, then re-checks the address at connect time. */
export async function safeFetch(url: string | URL, init: RequestInit = {}, opts: OutboundUrlOptions = {}): Promise<Response> {
  const u = await assertSafeOutboundUrl(String(url), { resolveDns: true, ...opts });
  return undiciFetch(u, { ...(init as any), dispatcher: outboundAgent() }) as unknown as Promise<Response>;
}
