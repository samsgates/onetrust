/**
 * Safely encodes a single CSV cell against both RFC 4180 quoting issues and
 * spreadsheet formula injection (=, +, -, @, tab, CR — including with leading spaces).
 */
export function csvCell(v: unknown): string {
  const s = v === null || v === undefined ? '' : String(v);
  // Plain signed numbers (e.g. -12.34) are not formulas and stay numeric in Excel.
  const isPureNumber = /^-?\d+(\.\d+)?$/.test(s);
  const safe = !isPureNumber && (/^[\s]*[=+\-@]/.test(s) || /^[\t\r]/.test(s)) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Escapes PostgreSQL LIKE/ILIKE wildcards (%, _, \) for use with ESCAPE '\'. */
export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => `\\${m}`);
}
