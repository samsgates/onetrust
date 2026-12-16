import type { SelectOption } from '../components/ui';
import { PLATFORM_LABELS, CATEGORY_LABELS } from './format';

export const PLATFORM_OPTIONS: SelectOption[] = Object.entries(PLATFORM_LABELS).map(([value, label]) => ({ value, label }));

export const CATEGORY_OPTIONS: SelectOption[] = Object.entries(CATEGORY_LABELS).map(([value, label]) => ({
  value,
  label: `${value} — ${label}`,
}));

export const DATA_CLASS_OPTIONS: SelectOption[] = [
  { value: 'public', label: 'Public', hint: 'Publicly available data' },
  { value: 'internal', label: 'Internal', hint: 'Internal company operational data' },
  { value: 'confidential', label: 'Confidential', hint: 'Sensitive business or commercial data' },
  { value: 'personal', label: 'Personal (PII)', hint: 'Personal identifiable information' },
  { value: 'pii', label: 'PII (explicit)', hint: 'Allows PII through redaction policies' },
  { value: 'customer_personal', label: 'Customer personal', hint: 'End-customer personal records' },
  { value: 'financial', label: 'Financial', hint: 'Billing, invoices, payments, ledger' },
  { value: 'health', label: 'Health (PHI)', hint: 'Protected health or medical records' },
  { value: 'regulated', label: 'Regulated', hint: 'Subject to statutory compliance' },
  { value: 'source_code', label: 'Source code', hint: 'Proprietary repositories & IP' },
  { value: 'credentials', label: 'Credentials', hint: 'Secrets, tokens, IAM objects' },
];

export const PII_ENTITY_OPTIONS: SelectOption[] = [
  { value: 'EMAIL', label: 'Email addresses' },
  { value: 'PHONE', label: 'Phone numbers' },
  { value: 'CREDIT_CARD', label: 'Credit card numbers' },
  { value: 'IBAN', label: 'Bank account (IBAN)' },
  { value: 'US_SSN', label: 'US Social Security Number' },
  { value: 'UK_NINO', label: 'UK National Insurance Number' },
  { value: 'IP_ADDRESS', label: 'IP addresses' },
];

export const PRESET_MODEL_OPTIONS: SelectOption[] = [
  { value: 'gpt-4.1', label: 'gpt-4.1', hint: 'OpenAI' },
  { value: 'gpt-4.1-mini', label: 'gpt-4.1-mini', hint: 'OpenAI · fast' },
  { value: 'gpt-4o', label: 'gpt-4o', hint: 'OpenAI' },
  { value: 'gpt-4o-mini', label: 'gpt-4o-mini', hint: 'OpenAI · fast' },
  { value: 'o3-mini', label: 'o3-mini', hint: 'OpenAI · reasoning' },
  { value: 'claude-sonnet-4-20250514', label: 'claude-sonnet-4-20250514', hint: 'Anthropic' },
  { value: 'claude-3-7-sonnet', label: 'claude-3-7-sonnet', hint: 'Anthropic' },
  { value: 'claude-3-5-haiku', label: 'claude-3-5-haiku', hint: 'Anthropic · fast' },
  { value: 'gemini-2.5-pro', label: 'gemini-2.5-pro', hint: 'Google' },
  { value: 'gemini-2.5-flash', label: 'gemini-2.5-flash', hint: 'Google · fast' },
  { value: 'amazon.nova-pro-v1:0', label: 'amazon.nova-pro-v1:0', hint: 'Bedrock' },
  { value: 'llama-3.3-70b', label: 'llama-3.3-70b', hint: 'Open weights' },
];

export const CURRENCY_OPTIONS: SelectOption[] = [
  { value: 'USD', label: 'USD — US Dollar' },
  { value: 'EUR', label: 'EUR — Euro' },
  { value: 'GBP', label: 'GBP — British Pound' },
  { value: 'CAD', label: 'CAD — Canadian Dollar' },
  { value: 'AUD', label: 'AUD — Australian Dollar' },
  { value: 'CHF', label: 'CHF — Swiss Franc' },
  { value: 'JPY', label: 'JPY — Japanese Yen' },
  { value: 'SGD', label: 'SGD — Singapore Dollar' },
  { value: 'INR', label: 'INR — Indian Rupee' },
];

export const TIMEZONE_OPTIONS: SelectOption[] = [
  { value: 'UTC', label: 'UTC' },
  { value: 'America/New_York', label: 'America/New_York (ET)' },
  { value: 'America/Chicago', label: 'America/Chicago (CT)' },
  { value: 'America/Denver', label: 'America/Denver (MT)' },
  { value: 'America/Los_Angeles', label: 'America/Los_Angeles (PT)' },
  { value: 'Europe/London', label: 'Europe/London (GMT/BST)' },
  { value: 'Europe/Paris', label: 'Europe/Paris (CET)' },
  { value: 'Europe/Berlin', label: 'Europe/Berlin (CET)' },
  { value: 'Asia/Dubai', label: 'Asia/Dubai (GST)' },
  { value: 'Asia/Kolkata', label: 'Asia/Kolkata (IST)' },
  { value: 'Asia/Singapore', label: 'Asia/Singapore (SGT)' },
  { value: 'Asia/Tokyo', label: 'Asia/Tokyo (JST)' },
  { value: 'Australia/Sydney', label: 'Australia/Sydney (AEST)' },
];

export const NOTIFICATION_EVENT_OPTIONS: SelectOption[] = [
  { value: 'approval', label: 'Approvals', hint: 'Governance, contract & gateway holds' },
  { value: 'breach', label: 'Breaches', hint: 'Contract, cost cap & SLA breaches' },
  { value: 'finding', label: 'Findings', hint: 'Anomalies, drift & cost findings' },
  { value: 'policy', label: 'Policies', hint: 'Policy violations & activations' },
  { value: 'recertify', label: 'Recertification', hint: 'Periodic governance reviews due' },
  { value: 'connector', label: 'Connectors', hint: 'Integration errors & sync degradation' },
  { value: 'change', label: 'Change actions', hint: 'Recommendations, actions & experiments' },
  { value: 'system', label: 'System', hint: 'Platform & operational notices' },
];

export const WEBHOOK_EVENT_OPTIONS: SelectOption[] = [
  { value: 'agent.discovered', label: 'agent.discovered', hint: 'Agent' },
  { value: 'discovery.shadow_ai_found', label: 'discovery.shadow_ai_found', hint: 'Shadow AI' },
  { value: 'discovery.secret_exposed', label: 'discovery.secret_exposed', hint: 'Shadow AI' },
  { value: 'agent.registered', label: 'agent.registered', hint: 'Agent' },
  { value: 'agent.updated', label: 'agent.updated', hint: 'Agent' },
  { value: 'agent.state_changed', label: 'agent.state_changed', hint: 'Agent' },
  { value: 'agent.version_created', label: 'agent.version_created', hint: 'Agent' },
  { value: 'agent.members_changed', label: 'agent.members_changed', hint: 'Multi-agent' },
  { value: 'policy.activated', label: 'policy.activated', hint: 'Policy' },
  { value: 'policy.violation', label: 'policy.violation', hint: 'Policy' },
  { value: 'guardrail.blocked', label: 'guardrail.blocked', hint: 'Guardrail' },
  { value: 'approval.requested', label: 'approval.requested', hint: 'Approval' },
  { value: 'approval.decided', label: 'approval.decided', hint: 'Approval' },
  { value: 'contract.approved', label: 'contract.approved', hint: 'Value' },
  { value: 'contract.breached', label: 'contract.breached', hint: 'Value' },
  { value: 'ledger.updated', label: 'ledger.updated', hint: 'Ledger' },
  { value: 'ledger.period_closed', label: 'ledger.period_closed', hint: 'Ledger' },
  { value: 'finding.created', label: 'finding.created', hint: 'Change' },
  { value: 'recommendation.created', label: 'recommendation.created', hint: 'Change' },
  { value: 'action.executed', label: 'action.executed', hint: 'Change' },
  { value: 'action.verified', label: 'action.verified', hint: 'Change' },
  { value: 'connector.degraded', label: 'connector.degraded', hint: 'Integration' },
  { value: 'mcp.server_registered', label: 'mcp.server_registered', hint: 'MCP' },
  { value: 'mcp.server_state_changed', label: 'mcp.server_state_changed', hint: 'MCP' },
  { value: 'mcp.server_discovered', label: 'mcp.server_discovered', hint: 'MCP' },
  { value: 'mcp.tool_changed', label: 'mcp.tool_changed', hint: 'MCP' },
];

export const MCP_VENDOR_OPTIONS: SelectOption[] = [
  { value: 'Internal', label: 'Internal' },
  { value: 'GitHub', label: 'GitHub' },
  { value: 'Atlassian', label: 'Atlassian (Jira / Confluence)' },
  { value: 'ServiceNow', label: 'ServiceNow' },
  { value: 'Salesforce', label: 'Salesforce' },
  { value: 'Slack', label: 'Slack' },
  { value: 'Microsoft', label: 'Microsoft' },
  { value: 'Google', label: 'Google' },
  { value: 'AWS', label: 'AWS' },
  { value: 'Databricks', label: 'Databricks' },
  { value: 'Snowflake', label: 'Snowflake' },
  { value: 'Linear', label: 'Linear' },
  { value: 'Stripe', label: 'Stripe' },
  { value: 'PagerDuty', label: 'PagerDuty' },
];

export const SECRET_SCHEME_OPTIONS: SelectOption[] = [
  { value: 'vault://', label: 'HashiCorp Vault (vault://)', hint: 'secret/data/...' },
  { value: 'awssm://', label: 'AWS Secrets Manager (awssm://)', hint: 'region/secret-name' },
  { value: 'azurekv://', label: 'Azure Key Vault (azurekv://)', hint: 'vault-name/secret-name' },
  { value: 'gcpsm://', label: 'GCP Secret Manager (gcpsm://)', hint: 'projects/.../secrets/...' },
  { value: 'env://', label: 'Environment variable (env://)', hint: 'MY_SECRET_VAR' },
  { value: 'file://', label: 'Mounted secret file (file://)', hint: '/run/secrets/...' },
];

export function mergeOptions(primary: SelectOption[], extras: SelectOption[]): SelectOption[] {
  const seen = new Set<string>();
  const out: SelectOption[] = [];
  for (const list of [primary, extras]) {
    for (const o of list) {
      if (!o.value || seen.has(o.value)) continue;
      seen.add(o.value);
      out.push(o);
    }
  }
  return out;
}
