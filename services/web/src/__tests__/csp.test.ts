import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// The nginx CSP allows the inline pre-paint theme script by hash. Editing that script
// without updating deploy/security-headers.inc.template would blank the page in production.
describe('CSP', () => {
  it('pins the hash of the inline theme script', () => {
    const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1];
    const hash = createHash('sha256').update(script).digest('base64');
    const conf = readFileSync(resolve(process.cwd(), 'deploy/security-headers.inc.template'), 'utf8');
    expect(conf).toContain(`'sha256-${hash}'`);
  });
});
