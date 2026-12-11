import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Brand {
  name: string;
  productName: string;
  tagline: string;
  slug: string;
  workingName: boolean;
  outcomeRefAttribute: string;
  manifestApiVersion: string;
  cliName: string;
  agentTagKey: string;
}

// The product name lives in brand.config.json at the repository root (single place to rename).
function locate(): string {
  if (process.env.BRAND_CONFIG_PATH) return process.env.BRAND_CONFIG_PATH;
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const candidate = resolve(dir, 'brand.config.json');
    if (existsSync(candidate)) return candidate;
    dir = resolve(dir, '..');
  }
  throw new Error('brand.config.json not found; set BRAND_CONFIG_PATH');
}

export const brand: Brand = JSON.parse(readFileSync(locate(), 'utf8')) as Brand;
