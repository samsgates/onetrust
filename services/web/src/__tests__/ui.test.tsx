import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Chips, Confirm, StatusPill } from '../components/ui';

afterEach(cleanup);

describe('Confirm', () => {
  it('stays disabled until the exact name is typed, then passes the reason', async () => {
    const onConfirm = vi.fn();
    render(<Confirm title="Pause" body="x" confirmLabel="Pause now" requireText="L1 resolver" onConfirm={onConfirm} onClose={() => undefined} />);
    const btn = screen.getByRole('button', { name: 'Pause now' }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Type "L1 resolver"/), { target: { value: 'L1 resolver' } });
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'Incident 42' } });
    expect(btn.disabled).toBe(false);
    fireEvent.click(btn);
    await Promise.resolve();
    expect(onConfirm).toHaveBeenCalledWith('Incident 42');
  });
});

describe('Chips and pills', () => {
  it('marks the active chip as pressed', () => {
    const onChange = vi.fn();
    render(<Chips value="b" onChange={onChange} options={[{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }]} />);
    expect(screen.getByRole('button', { name: 'B' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'A' }));
    expect(onChange).toHaveBeenCalledWith('a');
  });
  it('renders a status label', () => {
    render(<StatusPill status="enforce" label="Enforce" />);
    expect(screen.getByText('Enforce')).toBeTruthy();
  });
});
