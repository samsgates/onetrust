export const DAY_MS = 86_400_000;
export const isoDate = (d: Date): string => d.toISOString().slice(0, 10);
export const parseDate = (s: string): Date => new Date(`${s}T00:00:00.000Z`);
export const addDays = (d: Date, n: number): Date => new Date(d.getTime() + n * DAY_MS);
export const monthOf = (d: Date | string): string => (typeof d === 'string' ? d : isoDate(d)).slice(0, 7);
export function daysInMonth(period: string): number {
  const [y, m] = period.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}
export function monthRange(period: string): { from: string; to: string } {
  const [y, m] = period.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1));
  const to = new Date(Date.UTC(y, m, 0));
  return { from: isoDate(from), to: isoDate(to) };
}
export function* eachDay(from: string, to: string): Generator<string> {
  for (let d = parseDate(from); d <= parseDate(to); d = addDays(d, 1)) yield isoDate(d);
}
/** Add business days (Mon-Fri) to a timestamp. */
export function addBusinessDays(start: Date, days: number): Date {
  const d = new Date(start);
  let added = 0;
  while (added < days) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) added++;
  }
  return d;
}
