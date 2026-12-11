import type { Router } from '../../http/app.js';
import { config } from '../../config.js';
import { brand } from '../../brand.js';

/**
 * Where agents connect: the public gateway and OTLP endpoints, and the attribute names the
 * SDKs and the CLI's one-step `agents connect` write into an agent's environment.
 */
export function connectRoutes(r: Router) {
  r.route('GET', '/v1/connect-info', 'agents:read', async () => {
    const c = config();
    return {
      gateway_url: c.GATEWAY_PUBLIC_URL || null,
      otlp_url: c.OTLP_PUBLIC_URL || null,
      brand_slug: brand.slug,
      outcome_ref_attribute: brand.outcomeRefAttribute,
      agent_id_attribute: `${brand.slug}.agent.id`
    };
  });
}
