import { useState } from 'react';
import { post } from '../lib/api';
import { CATEGORY_LABELS, PLATFORM_LABELS } from '../lib/format';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { Field, Modal } from './ui';

const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

/** Register an agent (developer registration channel). The API opens an intake item. */
export function RegisterAgent({ onClose, onDone }: { onClose: () => void; onDone: (agent: any) => void }) {
  const bus = useApi<any>('/v1/business-units');
  const people = useApi<any>('/v1/people?limit=200');
  const toast = useToast();
  const [f, setF] = useState({ name: '', category: 'TASK', platform: 'servicenow', bu_id: '', owner_id: '', purpose: '', risk_tier: '3', autonomy_level: '1', data_classes: 'internal', models: '', tools: '', user_population: 'employees' });
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const submit = async () => {
    setBusy(true);
    try {
      const a = await post('/v1/agents', {
        name: f.name, category: f.category, platform: f.platform, bu_id: f.bu_id || undefined, owner_id: f.owner_id || undefined, purpose: f.purpose,
        risk_tier: Number(f.risk_tier), autonomy_level: Number(f.autonomy_level), data_classes: list(f.data_classes), models: list(f.models), tools: list(f.tools), user_population: f.user_population
      });
      toast(`${a.name} registered; intake opened`);
      onDone(a);
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  return (
    <Modal wide title="Register agent" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy || f.name.length < 3 || f.purpose.length < 10} onClick={submit}>Register</button></>}>
      <div className="grid g2">
        <Field label="Name"><input className="input" value={f.name} onChange={set('name')} autoFocus /></Field>
        <Field label="Platform"><select className="input" value={f.platform} onChange={set('platform')}>{Object.entries(PLATFORM_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        <Field label="Category"><select className="input" value={f.category} onChange={set('category')}>{Object.entries(CATEGORY_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        <Field label="Business unit"><select className="input" value={f.bu_id} onChange={set('bu_id')}><option value="">Choose…</option>{(bus.data?.items ?? []).map((b: any) => <option key={b.bu_id} value={b.bu_id}>{b.name}</option>)}</select></Field>
        <Field label="Owner"><select className="input" value={f.owner_id} onChange={set('owner_id')}><option value="">Choose…</option>{(people.data?.items ?? []).map((p: any) => <option key={p.person_id} value={p.person_id}>{p.display_name}</option>)}</select></Field>
        <Field label="Who uses it"><select className="input" value={f.user_population} onChange={set('user_population')}><option value="employees">Employees</option><option value="customers">Customers</option><option value="public">Public</option><option value="none">No direct users</option></select></Field>
        <Field label="Risk tier (proposed)"><select className="input" value={f.risk_tier} onChange={set('risk_tier')}><option value="1">Tier 1 · critical</option><option value="2">Tier 2 · high</option><option value="3">Tier 3 · standard</option></select></Field>
        <Field label="Autonomy"><select className="input" value={f.autonomy_level} onChange={set('autonomy_level')}><option value="0">0 · suggests only</option><option value="1">1 · acts with approval</option><option value="2">2 · acts within bounds</option><option value="3">3 · acts freely</option></select></Field>
        <Field label="Data classes" hint="Comma separated, e.g. internal, personal"><input className="input" value={f.data_classes} onChange={set('data_classes')} /></Field>
        <Field label="Models" hint="Comma separated"><input className="input" value={f.models} onChange={set('models')} /></Field>
      </div>
      <Field label="Tools it can call" hint="Comma separated, e.g. servicenow.incident.update"><input className="input" value={f.tools} onChange={set('tools')} /></Field>
      <Field label="Purpose"><textarea className="input" value={f.purpose} onChange={set('purpose')} placeholder="What outcome does this agent deliver, for whom?" /></Field>
    </Modal>
  );
}
