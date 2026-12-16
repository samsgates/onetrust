import type { Adapter } from '../types.js';
import { servicenow } from './servicenow.js';
import { microsoft } from './microsoft.js';
import { jira } from './jira.js';
import { openai, anthropic } from './model-providers.js';
import { focus } from './focus.js';
import { salesforce } from './salesforce.js';
import { generic } from './generic.js';
import { phoenix } from './phoenix.js';
import { github, gitlab } from './code-scan.js';
import { awsScan, azureScan, gcpScan } from './cloud-scan.js';

const planned = (kind: string, title: string, vendor: string, category: Adapter['category'], functions: Adapter['functions']): Adapter => ({
  kind, title, vendor, category, maturity: 'planned', functions, scopes: { read: [], act: [] }, configFields: []
});

/** Connector catalogue (FR-INT-01). "planned" entries are listed so tenants see coverage; they cannot run yet. */
export const ADAPTERS: Adapter[] = [
  microsoft, servicenow, salesforce, jira, openai, anthropic, focus, generic, phoenix,
  // Shadow AI scanners (FR-DSC-06): code repositories and cloud accounts.
  github, gitlab, awsScan, azureScan, gcpScan,
  planned('azure_foundry', 'Azure AI Foundry', 'Microsoft', 'agent_platform', ['discover', 'telemetry']),
  planned('bedrock_agentcore', 'Amazon Bedrock AgentCore', 'Amazon Web Services', 'agent_platform', ['discover', 'telemetry', 'act']),
  planned('vertex_agent_builder', 'Google Vertex AI Agent Builder', 'Google Cloud', 'agent_platform', ['discover', 'telemetry']),
  planned('databricks', 'Databricks Mosaic AI', 'Databricks', 'agent_platform', ['discover', 'telemetry']),
  planned('sap_joule', 'SAP Joule and BTP', 'SAP', 'agent_platform', ['discover']),
  planned('uipath', 'UiPath', 'UiPath', 'agent_platform', ['discover', 'telemetry', 'act']),
  planned('adobe', 'Adobe Experience Platform agents', 'Adobe', 'agent_platform', ['discover']),
  planned('workday', 'Workday time records', 'Workday', 'hr', ['evidence']),
  planned('slack', 'Slack approvals', 'Slack', 'chat', ['act'])
];
export const adapterFor = (kind: string) => ADAPTERS.find((a) => a.kind === kind);
