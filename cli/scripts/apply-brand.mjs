// Copies the brand (name, CLI command, manifest apiVersion) from the repository's single
// brand.config.json into the CLI build, so a rename is one file edit plus a rebuild.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const brandPath = [join(here, '../../brand.config.json'), join(here, '../brand.config.json')].find(existsSync);
if (!brandPath) { console.error('brand.config.json not found'); process.exit(1); }
const brand = JSON.parse(readFileSync(brandPath, 'utf8'));
writeFileSync(join(here, '../dist/brand.json'), JSON.stringify({ name: brand.name, slug: brand.slug, cliName: brand.cliName, manifestApiVersion: brand.manifestApiVersion }, null, 2));
const pkgPath = join(here, '../package.json');
const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
pkg.bin = { [brand.cliName]: 'dist/main.js' };
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
