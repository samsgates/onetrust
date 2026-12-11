import { badRequest } from './errors.js';

export interface Page<T> { items: T[]; next_cursor: string | null }

export function parseLimit(raw: unknown, def = 50): number {
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 500) throw badRequest('limit must be an integer between 1 and 500');
  return n;
}

/** Opaque keyset cursor: base64url JSON of the last row's sort key values. */
export function encodeCursor(values: unknown[]): string {
  return Buffer.from(JSON.stringify(values)).toString('base64url');
}
export function decodeCursor(raw: unknown): unknown[] | null {
  if (raw === undefined || raw === null || raw === '') return null;
  try {
    const v = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (!Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw badRequest('Invalid cursor');
  }
}

export function pageOf<T>(rows: T[], limit: number, key: (row: T) => unknown[]): Page<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  return { items, next_cursor: hasMore ? encodeCursor(key(items[items.length - 1])) : null };
}
