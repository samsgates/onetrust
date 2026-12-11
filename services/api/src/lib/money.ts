/** Fixed-point helpers: amounts are handled as integers of 1/10000 to avoid float drift. */
const SCALE = 10000;
export const toUnits = (n: number | string): number => Math.round(Number(n) * SCALE);
export const fromUnits = (u: number): number => u / SCALE;
export const round4 = (n: number): number => Math.round(n * SCALE) / SCALE;
export const round2 = (n: number): number => Math.round(n * 100) / 100;
export function sum(values: number[]): number {
  return fromUnits(values.reduce((a, v) => a + toUnits(v), 0));
}
