import { currentPeriod, monthLabel } from '../lib/format';

export function PeriodSelect({ value, onChange, months = 13 }: { value: string; onChange: (p: string) => void; months?: number }) {
  const opts = Array.from({ length: months }, (_, i) => currentPeriod(-i));
  return (
    <label className="row small muted">Period
      <select className="input" style={{ width: 170 }} value={value} onChange={(e) => onChange(e.target.value)}>
        {opts.map((p) => <option key={p} value={p}>{monthLabel(p)}</option>)}
      </select>
    </label>
  );
}
