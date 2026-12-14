import { useState } from 'react';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { Card, Chips, CopyButton, Loading } from './ui';

/**
 * Displays the live Gateway & OpenTelemetry Ingest (HTTP + gRPC) URLs with one-click copy
 * buttons and ready-to-paste integration snippets for existing and new agents.
 */
export function ConnectEndpoints({ agentSlug, agentKey }: { agentSlug?: string; agentKey?: string }) {
  const info = useApi<any>('/v1/connect-info');
  const toast = useToast();
  const [mode, setMode] = useState<'existing' | 'new' | 'otel'>('existing');

  if (!info.data) return <Card title="Agent gateway & telemetry endpoints"><Loading rows={3} /></Card>;

  const d = info.data;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const gw = (d.gateway_url || `${origin}/gateway`).replace(/\/$/, '');
  const otlpBase = (d.otlp_url || `${origin}/otlp`).replace(/\/$/, '');
  const otlpTraces = d.otlp_traces_url || `${otlpBase}/v1/traces`;
  const otlpGrpc = d.otlp_grpc_url || `${origin}:443`;
  const keyPlaceholder = agentKey || 'ak_<your-agent-key>';
  const slug = agentSlug || '<agent-slug>';
  const agentAttr = d.agent_id_attribute || 'onetrust.agent.id';

  const rows: { label: string; value: string; hint: string }[] = [
    { label: 'Gateway base URL', value: gw, hint: 'Base URL for all agent LLM, MCP & guardrail traffic' },
    { label: 'OpenAI-compatible proxy', value: `${gw}/v1`, hint: 'Set OPENAI_BASE_URL here (/v1/chat/completions, /v1/responses)' },
    { label: 'Anthropic proxy', value: gw, hint: 'Set ANTHROPIC_BASE_URL here (/v1/messages)' },
    { label: 'MCP gateway template', value: `${gw}/mcp/<server-slug>`, hint: 'Route MCP tool calls through the governed registry' },
    { label: 'Guardrail decide API', value: `${gw}/v1/decide`, hint: 'Explicit policy & approval checks from custom agents' },
    { label: 'OpenTelemetry OTLP / HTTP', value: otlpTraces, hint: 'POST protobuf or JSON traces (header: x-agent-key)' },
    { label: 'OpenTelemetry OTLP / gRPC', value: otlpGrpc, hint: 'gRPC streaming over HTTP/2 (metadata: x-agent-key)' },
  ];

  const existingSnippet = `# 1. Zero-code: point your existing agent's SDKs at the Gateway & OTLP Ingest
export OPENAI_BASE_URL="${gw}/v1"
export OPENAI_API_KEY="${keyPlaceholder}"
export ANTHROPIC_BASE_URL="${gw}"
export ANTHROPIC_API_KEY="${keyPlaceholder}"

# 2. Stream OpenTelemetry traces (OTLP/HTTP)
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${otlpTraces}"
export OTEL_EXPORTER_OTLP_HEADERS="x-agent-key=${keyPlaceholder}"
export OTEL_RESOURCE_ATTRIBUTES="${agentAttr}=${slug}"`;

  const newAgentSnippet = `from controltower import Gateway, telemetry

# 1. Start OpenTelemetry trace streaming
telemetry.configure(
    endpoint="${otlpTraces}",
    agent_key="${keyPlaceholder}",
    agent_id="${slug}",
)

# 2. Enforce guardrails & MCP tool policies
gw = Gateway("${gw}", "${keyPlaceholder}")
gw.check("tool_call", tool="servicenow.incident.update", operation="write")

# 3. Call LLMs through the governed gateway (OpenAI / Anthropic)
from openai import OpenAI
client = OpenAI(base_url="${gw}/v1", api_key="${keyPlaceholder}")`;

  const otelSnippet = `# Option A — OTLP / HTTP (works everywhere, including behind Cloudflare)
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT="${otlpTraces}"
export OTEL_EXPORTER_OTLP_HEADERS="x-agent-key=${keyPlaceholder}"
export OTEL_RESOURCE_ATTRIBUTES="service.name=${slug},${agentAttr}=${slug}"

# Option B — OTLP / gRPC (streaming over HTTP/2)
export OTEL_EXPORTER_OTLP_PROTOCOL="grpc"
export OTEL_EXPORTER_OTLP_ENDPOINT="${otlpGrpc}"
export OTEL_EXPORTER_OTLP_HEADERS="x-agent-key=${keyPlaceholder}"
export OTEL_RESOURCE_ATTRIBUTES="service.name=${slug},${agentAttr}=${slug}"`;

  const snippet = mode === 'existing' ? existingSnippet : mode === 'new' ? newAgentSnippet : otelSnippet;

  return (
    <Card
      title="Agent gateway & OpenTelemetry endpoints"
      actions={<span className="muted small">Authenticate with header <code className="mono">x-agent-key</code></span>}
    >
      <div className="stack lg">
        <div className="table-wrap">
          <table className="t">
            <thead>
              <tr><th>Endpoint</th><th>URL</th><th /></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.label}>
                  <td><strong>{r.label}</strong><div className="muted small">{r.hint}</div></td>
                  <td className="mono small" style={{ wordBreak: 'break-all' }}>{r.value}</td>
                  <td className="right"><CopyButton text={r.value} onCopied={() => toast(`${r.label} copied`)} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="stack" style={{ gap: 10 }}>
          <div className="row between">
            <Chips
              value={mode}
              onChange={setMode}
              options={[
                { key: 'existing', label: 'Existing agent (zero-code)' },
                { key: 'new', label: 'New agent (SDK)' },
                { key: 'otel', label: 'OpenTelemetry HTTP & gRPC' },
              ]}
            />
            <CopyButton text={snippet} label="Copy snippet" onCopied={() => toast('Snippet copied')} />
          </div>
          <pre className="input code" style={{ margin: 0, overflowX: 'auto', whiteSpace: 'pre', minHeight: 'auto' }}>{snippet}</pre>
        </div>
      </div>
    </Card>
  );
}
