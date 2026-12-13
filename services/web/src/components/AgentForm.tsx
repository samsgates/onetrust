import { useMemo, useState } from 'react';
import { post } from '../lib/api';
import {
  CATEGORY_OPTIONS,
  DATA_CLASS_OPTIONS,
  PLATFORM_OPTIONS,
  PRESET_MODEL_OPTIONS,
  mergeOptions,
} from '../lib/options';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { Combobox, Field, Modal, MultiSelect, type SelectOption } from './ui';

const COMMON_TOOL_OPTIONS: SelectOption[] = [
  { value: 'servicenow.incident.read', label: 'servicenow.incident.read', hint: 'ITSM' },
  { value: 'servicenow.incident.update', label: 'servicenow.incident.update', hint: 'ITSM' },
  { value: 'jira.issue.create', label: 'jira.issue.create', hint: 'Issue tracker' },
  { value: 'jira.issue.update', label: 'jira.issue.update', hint: 'Issue tracker' },
  { value: 'salesforce.case.read', label: 'salesforce.case.read', hint: 'CRM' },
  { value: 'salesforce.case.update', label: 'salesforce.case.update', hint: 'CRM' },
  { value: 'slack.message.post', label: 'slack.message.post', hint: 'Messaging' },
  { value: 'github.pr.create', label: 'github.pr.create', hint: 'Code' },
  { value: 'email.send', label: 'email.send', hint: 'Email' },
  { value: 'kb.search', label: 'kb.search', hint: 'Knowledge base' },
];

/** Register an agent (developer registration channel). The API opens an intake item. */
export function RegisterAgent({ onClose, onDone }: { onClose: () => void; onDone: (agent: any) => void }) {
  const bus = useApi<any>('/v1/business-units');
  const people = useApi<any>('/v1/people?limit=200');
  const modelsApi = useApi<any>('/v1/models');
  const mcpApi = useApi<any>('/v1/mcp-servers?limit=200');
  const toast = useToast();
  const [f, setF] = useState({
    name: '',
    category: 'TASK',
    platform: 'servicenow',
    bu_id: '',
    owner_id: '',
    purpose: '',
    risk_tier: '3',
    autonomy_level: '1',
    data_classes: ['internal'] as string[],
    models: [] as string[],
    tools: [] as string[],
    user_population: 'employees',
  });
  const [busy, setBusy] = useState(false);

  const buOptions = useMemo<SelectOption[]>(() => (bus.data?.items ?? []).map((b: any) => ({
    value: b.bu_id,
    label: b.name,
    hint: b.cost_centre || undefined,
  })), [bus.data]);

  const ownerOptions = useMemo<SelectOption[]>(() => (people.data?.items ?? []).map((p: any) => ({
    value: p.person_id,
    label: p.display_name,
    hint: p.email || p.title || undefined,
  })), [people.data]);

  const modelOptions = useMemo<SelectOption[]>(() => {
    const apiOpts: SelectOption[] = (modelsApi.data?.items ?? []).map((m: any) => ({
      value: m.name,
      label: m.name,
      hint: m.provider || undefined,
    }));
    return mergeOptions(apiOpts, PRESET_MODEL_OPTIONS);
  }, [modelsApi.data]);

  const toolOptions = useMemo<SelectOption[]>(() => {
    const mcpOpts: SelectOption[] = (mcpApi.data?.items ?? []).map((s: any) => ({
      value: `${s.slug}.*`,
      label: `${s.slug}.*`,
      hint: `MCP · ${s.name}`,
    }));
    return mergeOptions(mcpOpts, COMMON_TOOL_OPTIONS);
  }, [mcpApi.data]);

  const submit = async () => {
    setBusy(true);
    try {
      const a = await post('/v1/agents', {
        name: f.name.trim(),
        category: f.category,
        platform: f.platform,
        bu_id: f.bu_id || undefined,
        owner_id: f.owner_id || undefined,
        purpose: f.purpose.trim(),
        risk_tier: Number(f.risk_tier),
        autonomy_level: Number(f.autonomy_level),
        data_classes: f.data_classes,
        models: f.models,
        tools: f.tools,
        user_population: f.user_population,
      });
      toast(`${a.name} registered; intake opened`);
      onDone(a);
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  return (
    <Modal wide title="Register agent" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || f.name.trim().length < 3 || f.purpose.trim().length < 10} onClick={submit}>Register</button></>}>
      <div className="grid g2">
        <Field label="Name"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. IT Service Desk Triage" autoFocus /></Field>
        <Field label="Platform">
          <Combobox value={f.platform} onChange={(v) => setF({ ...f, platform: v || 'custom' })} options={PLATFORM_OPTIONS} allowCustom clearable={false} placeholder="Select platform…" ariaLabel="Platform" />
        </Field>
        <Field label="Category">
          <Combobox value={f.category} onChange={(v) => setF({ ...f, category: v || 'TASK' })} options={CATEGORY_OPTIONS} clearable={false} placeholder="Select category…" ariaLabel="Category" />
        </Field>
        <Field label="Business unit">
          <Combobox value={f.bu_id} onChange={(v) => setF({ ...f, bu_id: v })} options={buOptions} placeholder="Select business unit…" ariaLabel="Business unit" />
        </Field>
        <Field label="Owner">
          <Combobox value={f.owner_id} onChange={(v) => setF({ ...f, owner_id: v })} options={ownerOptions} placeholder="Search people…" ariaLabel="Owner" />
        </Field>
        <Field label="Who uses it">
          <select className="input" value={f.user_population} onChange={(e) => setF({ ...f, user_population: e.target.value })}>
            <option value="employees">Employees</option>
            <option value="customers">Customers</option>
            <option value="public">Public</option>
            <option value="none">No direct users</option>
          </select>
        </Field>
        <Field label="Risk tier (proposed)">
          <select className="input" value={f.risk_tier} onChange={(e) => setF({ ...f, risk_tier: e.target.value })}>
            <option value="1">Tier 1 · critical</option>
            <option value="2">Tier 2 · high</option>
            <option value="3">Tier 3 · standard</option>
            <option value="4">Tier 4 · low</option>
          </select>
        </Field>
        <Field label="Autonomy">
          <select className="input" value={f.autonomy_level} onChange={(e) => setF({ ...f, autonomy_level: e.target.value })}>
            <option value="0">0 · suggests only</option>
            <option value="1">1 · acts with approval</option>
            <option value="2">2 · acts within bounds</option>
            <option value="3">3 · acts freely</option>
          </select>
        </Field>
        <Field label="Data classes" hint="Select all data classifications this agent accesses">
          <MultiSelect values={f.data_classes} onChange={(v) => setF({ ...f, data_classes: v })} options={DATA_CLASS_OPTIONS} allowCustom placeholder="Select data classes…" ariaLabel="Data classes" />
        </Field>
        <Field label="Models" hint="Pick from registered/common models or add custom">
          <MultiSelect values={f.models} onChange={(v) => setF({ ...f, models: v })} options={modelOptions} allowCustom placeholder="Select models…" ariaLabel="Models" />
        </Field>
      </div>
      <Field label="Tools it can call" hint="Select MCP tools or enter tool names (press Enter to add custom)">
        <MultiSelect values={f.tools} onChange={(v) => setF({ ...f, tools: v })} options={toolOptions} allowCustom placeholder="Select tools…" ariaLabel="Tools it can call" />
      </Field>
      <Field label="Purpose" hint="At least 10 characters">
        <textarea className="input" value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} placeholder="What outcome does this agent deliver, for whom?" />
      </Field>
    </Modal>
  );
}
