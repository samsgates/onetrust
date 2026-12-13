import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Combobox, CopyButton, MultiSelect, SecretRefInput } from '../components/ui';
import { ago, compact, ms, signedMoney } from '../lib/format';
import { mergeOptions } from '../lib/options';

afterEach(cleanup);

describe('Combobox', () => {
  const opts = [
    { value: 'openai', label: 'OpenAI', hint: 'GPT models' },
    { value: 'anthropic', label: 'Anthropic', hint: 'Claude models' },
    { value: 'google', label: 'Google Vertex', hint: 'Gemini' },
  ];

  it('filters options and selects via keyboard', () => {
    const onChange = vi.fn();
    render(<Combobox value="" onChange={onChange} options={opts} ariaLabel="Provider" />);
    const input = screen.getByRole('combobox', { name: 'Provider' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'claude' } });
    expect(screen.getByText('Anthropic')).toBeTruthy();
    expect(screen.queryByText('OpenAI')).toBeNull();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('anthropic');
  });

  it('supports custom values when allowCustom is enabled and clears selection', () => {
    const onChange = vi.fn();
    const { rerender } = render(<Combobox value="" onChange={onChange} options={opts} allowCustom ariaLabel="Provider" />);
    const input = screen.getByRole('combobox', { name: 'Provider' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'mistral' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('mistral');

    rerender(<Combobox value="openai" onChange={onChange} options={opts} clearable ariaLabel="Provider" />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(onChange).toHaveBeenCalledWith('');
  });
});

describe('MultiSelect', () => {
  const opts = [
    { value: 'internal', label: 'Internal' },
    { value: 'personal', label: 'Personal (PII)' },
    { value: 'financial', label: 'Financial' },
  ];

  it('toggles multiple values, removes chips, and adds custom tags', () => {
    const onChange = vi.fn();
    const { rerender } = render(<MultiSelect values={['internal']} onChange={onChange} options={opts} allowCustom ariaLabel="Data classes" />);
    expect(screen.getByText('Internal')).toBeTruthy();

    const input = screen.getByRole('combobox', { name: 'Data classes' });
    fireEvent.focus(input);
    fireEvent.mouseDown(screen.getByRole('option', { name: /Financial/ }));
    expect(onChange).toHaveBeenCalledWith(['internal', 'financial']);

    rerender(<MultiSelect values={['internal', 'financial']} onChange={onChange} options={opts} allowCustom ariaLabel="Data classes" />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Internal' }));
    expect(onChange).toHaveBeenCalledWith(['financial']);

    fireEvent.change(input, { target: { value: 'custom_tag' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith(['internal', 'financial', 'custom_tag']);
  });
});

describe('SecretRefInput', () => {
  it('combines scheme dropdown and path, and auto-detects pasted full references', () => {
    const onChange = vi.fn();
    const { rerender } = render(<SecretRefInput value="" onChange={onChange} />);
    const scheme = screen.getByRole('combobox', { name: 'Secret store' }) as HTMLSelectElement;
    const path = screen.getByRole('textbox') as HTMLInputElement;

    fireEvent.change(path, { target: { value: 'kv/data/sn#token' } });
    expect(onChange).toHaveBeenCalledWith('vault://kv/data/sn#token');

    rerender(<SecretRefInput value="vault://kv/data/sn#token" onChange={onChange} />);
    fireEvent.change(scheme, { target: { value: 'awssm://' } });
    expect(onChange).toHaveBeenCalledWith('awssm://kv/data/sn#token');

    fireEvent.change(path, { target: { value: 'env://MY_WEBHOOK_URL' } });
    expect(onChange).toHaveBeenCalledWith('env://MY_WEBHOOK_URL');
  });
});

describe('CopyButton & format helpers', () => {
  it('copies text via clipboard and invokes callback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const onCopied = vi.fn();
    render(<CopyButton text="ak_secret_123" onCopied={onCopied} />);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('ak_secret_123');
    expect(onCopied).toHaveBeenCalled();
  });

  it('handles ClickHouse timestamps, invalid dates, NaN numbers, and option deduplication', () => {
    expect(ago('not-a-date')).toBe('—');
    expect(ago('2020-01-01 00:00:00')).toMatch(/d ago$/);
    expect(compact(Number.NaN)).toBe('—');
    expect(ms(Number.POSITIVE_INFINITY)).toBe('—');
    expect(signedMoney(Number.NaN)).toBe('—');
    expect(mergeOptions([{ value: 'a', label: 'A1' }], [{ value: 'a', label: 'A2' }, { value: 'b', label: 'B' }])).toEqual([
      { value: 'a', label: 'A1' },
      { value: 'b', label: 'B' },
    ]);
  });
});
