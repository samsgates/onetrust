import { useMemo, useState } from 'react';
import { del, post, qs } from '../lib/api';
import { ago, num } from '../lib/format';
import { useSession } from '../lib/session';
import { useToast } from '../lib/toast';
import { useApi } from '../lib/useApi';
import { Pill, useAction } from './ui';

const SOURCE_LABEL: Record<string, string> = { human: 'Reviewer', end_user: 'End user', evaluator: 'Evaluator', import: 'Imported' };
const tone = (score: number | null) => (score === null || score === undefined ? undefined : score >= 0.75 ? 'pos' : score >= 0.4 ? 'warn' : 'neg');

/**
 * Quality results on a trace, span or session: evaluator scores, reviewer labels, end-user
 * feedback and imported evaluations, plus a form for a reviewer to add or change theirs.
 */
export function Annotations({ traceId, spanId, sessionId, agentId }: { traceId?: string; spanId?: string; sessionId?: string; agentId?: string }) {
  const list = useApi<any>(`/v1/annotations${qs({ trace_id: traceId, session_id: traceId ? undefined : sessionId, limit: 500 })}`, [traceId, sessionId]);
  const items: any[] = useMemo(() => (list.data?.items ?? []).filter((a: any) => (spanId ? a.span_id === spanId || a.target_type === 'trace' : true)), [list.data, spanId]);
  const { can, me } = useSession();
  return (
    <div className="stack" style={{ gap: 6 }} aria-label="Annotations">
      <div className="row between"><span className="small muted">Quality{spanId ? ' (this span and its trace)' : ''}</span></div>
      {items.length === 0 ? <span className="small muted">No evaluations, reviews or feedback yet.</span> : (
        <div className="stack" style={{ gap: 4 }}>
          {items.map((a) => (
            <div key={a.annotation_id} className="row small annotation">
              <Pill tone={tone(a.score === null ? null : Number(a.score))}>{a.name}{a.label ? `: ${a.label.replace(/_/g, ' ')}` : ''}{a.score !== null && a.label === null ? `: ${num(Number(a.score), 2)}` : ''}</Pill>
              <span className="muted">{SOURCE_LABEL[a.source] ?? a.source}{a.author ? ` · ${a.author}` : ''}{a.target_type === 'span' ? ' · span' : ''} · {ago(a.updated_at)}</span>
              {a.explanation && <span className="grow" title={a.explanation}>{a.explanation.length > 160 ? `${a.explanation.slice(0, 159)}…` : a.explanation}</span>}
              {a.source === 'human' && a.identifier === me?.user_id && <button className="btn sm ghost" onClick={async () => { await del(`/v1/annotations/${a.annotation_id}`); list.reload(); }}>Remove</button>}
            </div>
          ))}
        </div>
      )}
      {can('annotations:write') && <ReviewForm traceId={traceId} spanId={spanId} sessionId={traceId ? undefined : sessionId} agentId={agentId} onSaved={list.reload} />}
    </div>
  );
}

function ReviewForm({ traceId, spanId, sessionId, agentId, onSaved }: { traceId?: string; spanId?: string; sessionId?: string; agentId?: string; onSaved: () => void }) {
  const cfgs = useApi<any>('/v1/annotation-configs');
  const configs: any[] = (cfgs.data?.items ?? []).filter((c: any) => c.name !== 'user_feedback');
  const [name, setName] = useState('');
  const [score, setScore] = useState('');
  const [note, setNote] = useState('');
  const [onSpan, setOnSpan] = useState(false);
  const { busy, run } = useAction();
  const toast = useToast();
  const cfg = configs.find((c) => c.name === name) ?? configs[0];
  if (!cfg) return null;
  const save = (label?: string) => run(async () => {
    await post('/v1/annotations', {
      trace_id: traceId, span_id: onSpan ? spanId : undefined, session_id: sessionId, agent_id: agentId, name: cfg.name,
      label, score: cfg.kind === 'continuous' && score !== '' ? Number(score) : undefined, explanation: note || undefined
    });
    setNote(''); setScore('');
    toast(`Saved ${cfg.name}`);
    onSaved();
  }, (e) => toast(e.message, true));
  return (
    <div className="review-form row small">
      <select className="input sm" style={{ width: 160 }} aria-label="Annotation" value={cfg.name} onChange={(e) => setName(e.target.value)}>
        {configs.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
      </select>
      {spanId && traceId && <label className="row small" style={{ gap: 4 }}><input type="checkbox" checked={onSpan} onChange={(e) => setOnSpan(e.target.checked)} /> on this span</label>}
      <input className="input sm grow" style={{ minWidth: 160 }} placeholder={cfg.kind === 'freeform' ? 'Note' : 'Why (optional)'} value={note} onChange={(e) => setNote(e.target.value)} aria-label="Explanation" />
      {cfg.kind === 'categorical' && cfg.labels.map((l: string) => <button key={l} className="btn sm" disabled={busy} onClick={() => save(l)}>{l.replace(/_/g, ' ')}</button>)}
      {cfg.kind === 'continuous' && <>
        <input className="input sm" style={{ width: 90 }} type="number" step="0.1" min={cfg.min_score ?? undefined} max={cfg.max_score ?? undefined} value={score} onChange={(e) => setScore(e.target.value)} aria-label="Score" placeholder={`${cfg.min_score ?? 0}–${cfg.max_score ?? 1}`} />
        <button className="btn sm" disabled={busy || score === ''} onClick={() => save()}>Save</button>
      </>}
      {cfg.kind === 'freeform' && <button className="btn sm" disabled={busy || !note} onClick={() => save()}>Add note</button>}
    </div>
  );
}
