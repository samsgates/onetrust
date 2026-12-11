import { config } from '../config.js';
import { unavailable } from '../lib/errors.js';

/** Client for the Python intelligence service (duplicates, forecasts, anomalies, KPI suggestions). */
async function call<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${config().INTELLIGENCE_URL}${path}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config().INTERNAL_SERVICE_TOKEN}` },
    signal: AbortSignal.timeout(60_000)
  }).catch((e) => { throw unavailable(`Intelligence service unreachable: ${e.message}`); });
  if (!res.ok) throw unavailable(`Intelligence service error ${res.status}`);
  return res.json() as Promise<T>;
}

export interface Intelligence {
  duplicates(agents: { id: string; name: string; purpose: string; description: string; tools: string[] }[], threshold?: number): Promise<{ clusters: { agent_ids: string[]; similarity: number }[] }>;
  forecast(series: { period: string; value: number }[], horizon: number): Promise<{ points: { period: string; mean: number; lower: number; upper: number }[]; method: string }>;
  anomalies(series: { t: string; value: number }[], sensitivity?: number): Promise<{ anomalies: { t: string; value: number; score: number; expected: number }[] }>;
  suggestKpi(description: string, category: string, templates: { id: string; text: string }[]): Promise<{ suggestions: { id: string; score: number }[] }>;
}

let impl: Intelligence = {
  duplicates: (agents, threshold = 0.9) => call('/v1/duplicates', { agents, threshold }),
  forecast: (series, horizon) => call('/v1/forecast', { series, horizon }),
  anomalies: (series, sensitivity = 3.5) => call('/v1/anomalies', { series, sensitivity }),
  suggestKpi: (description, category, templates) => call('/v1/kpi-suggest', { description, category, templates })
};
export const intelligence = () => impl;
export const setIntelligenceForTests = (i: Intelligence) => { impl = i; };
