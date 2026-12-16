import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApp } from './http/app.js';
import { config } from './config.js';
import { closePool } from './db/pool.js';
import { authRoutes } from './auth/routes.js';
import { registryRoutes } from './domain/registry/routes.js';
import { intakeRoutes } from './domain/intake/routes.js';
import { governanceRoutes } from './domain/governance/routes.js';
import { ledgerRoutes } from './domain/ledger/routes.js';
import { telemetryRoutes } from './domain/telemetry/routes.js';
import { costRoutes } from './domain/cost/routes.js';
import { discoveryRoutes } from './domain/discovery/routes.js';
import { changeRoutes } from './domain/change/routes.js';
import { portfolioRoutes } from './domain/portfolio/routes.js';
import { integrationRoutes } from './domain/integrations/routes.js';
import { adminRoutes } from './domain/admin/routes.js';
import { scimRoutes } from './domain/admin/scim.js';
import { dashboardRoutes } from './domain/dashboard/routes.js';
import { graphqlRoutes } from './graphql/schema.js';
import { internalRoutes } from './internal/routes.js';
import { connectRoutes } from './domain/registry/connect.js';
import { mcpRoutes } from './domain/mcp/routes.js';
import { qualityRoutes } from './domain/quality/routes.js';
import { datasetRoutes } from './domain/quality/dataset-routes.js';
import { incidentRoutes } from './domain/governance/incidents.js';
import { signer } from './services/signing.js';
import { brand } from './brand.js';
import type { Router } from './http/app.js';

export function registerAll(r: Router) {
  authRoutes(r); registryRoutes(r); intakeRoutes(r); governanceRoutes(r); ledgerRoutes(r); telemetryRoutes(r); costRoutes(r);
  discoveryRoutes(r); changeRoutes(r); portfolioRoutes(r); integrationRoutes(r); adminRoutes(r); scimRoutes(r); dashboardRoutes(r);
  graphqlRoutes(r); internalRoutes(r); connectRoutes(r); mcpRoutes(r); qualityRoutes(r); datasetRoutes(r); incidentRoutes(r);
  // Public key for verifying evidence packs and policy bundles.
  r.route('GET', '/v1/signing-keys', null, async () => ({ keys: [{ key_id: signer().keyId, alg: 'Ed25519', public_key_pem: signer().publicKeyPem }] }), { public: true });
  r.route('GET', '/v1/brand', null, async () => ({ name: brand.name, product_name: brand.productName, tagline: brand.tagline }), { public: true });
}

const isMain = !!process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const cfg = config();
  const app = await buildApp(registerAll);
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    try { await app.close(); } finally { await closePool(); process.exit(0); }
  };
  process.on('SIGTERM', close); process.on('SIGINT', close);
  await app.listen({ host: cfg.HOST, port: cfg.PORT });
}
