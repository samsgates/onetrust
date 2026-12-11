import type { Adapter } from '../types.js';

/**
 * Generic OpenTelemetry and webhook sources. Data is pushed (OTLP to the ingest service,
 * business events to POST /v1/events), so this connector only records health and metadata.
 */
export const generic: Adapter = {
  kind: 'otel', title: 'OpenTelemetry (any framework)', vendor: 'OpenTelemetry', category: 'telemetry', maturity: 'ga', functions: ['telemetry'],
  scopes: { read: ['OTLP endpoint with an agent key or tenant ingest token'], act: [] },
  configFields: [{ key: 'service_name_prefix', label: 'service.name prefix (optional)', required: false }],
  async test() { return { ok: true, detail: 'Push connector: send OTLP to the ingest endpoint' }; }
};
