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
    const base = c.PUBLIC_BASE_URL.replace(/\/$/, '');
    const gw = (c.GATEWAY_PUBLIC_URL || `${base}/gateway`).replace(/\/$/, '');
    const otlpHttp = (c.OTLP_PUBLIC_URL || `${base}/otlp`).replace(/\/$/, '');
    const otlpGrpc = (c.OTLP_GRPC_PUBLIC_URL || `${base}`).replace(/\/$/, '');
    return {
      public_base_url: base,
      gateway_url: gw,
      otlp_url: otlpHttp,
      otlp_traces_url: otlpHttp.endsWith('/v1/traces') ? otlpHttp : `${otlpHttp}/v1/traces`,
      otlp_grpc_url: otlpGrpc,
      brand_slug: brand.slug,
      outcome_ref_attribute: brand.outcomeRefAttribute,
      agent_id_attribute: `${brand.slug}.agent.id`
    };
  });
}
