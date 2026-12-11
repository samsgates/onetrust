import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { StatusPill } from '../components/ui';
import { callable, mcpActions, statusSentence, toolTone } from '../lib/mcp';

afterEach(cleanup);

describe('MCP registry helpers', () => {
  it('offers the lifecycle actions the control plane allows', () => {
    expect(mcpActions('Discovered').map((a) => a.label)).toEqual(['Submit for approval', 'Retire']);
    expect(mcpActions('Intake').map((a) => a.label)).toEqual(['Retire']);
    expect(mcpActions('Approved').map((a) => a.to)).toEqual(['Restricted', 'Suspended', 'Retired']);
    expect(mcpActions('Suspended').map((a) => a.label)).toEqual(['Reinstate', 'Retire']);
    expect(mcpActions('Retired')).toEqual([]);
    expect(mcpActions('Approved').find((a) => a.to === 'Suspended')).toMatchObject({ danger: true, needsApprover: true });
  });

  it('says in plain words whether agents can call the server', () => {
    expect(callable('Restricted')).toBe(true);
    expect(callable('Intake')).toBe(false);
    expect(statusSentence({ status: 'Approved', tools_pending: 1, tools_changed: 1 })).toBe('Approved. 2 tools wait for review and cannot be called yet.');
    expect(statusSentence({ status: 'Approved', tools_pending: 0, unlisted_tools: 'allow' })).toMatch(/not in the catalogue/);
    expect(statusSentence({ status: 'Suspended' })).toMatch(/refuses every call/);
    expect(toolTone('Blocked')).toBe('neg');
  });

  it('colours registry states', () => {
    const { container } = render(<><StatusPill status="Suspended" /><StatusPill status="Pending" /></>);
    expect(screen.getByText('Suspended')).toBeTruthy();
    expect(container.querySelectorAll('.pill.neg').length).toBe(1);
    expect(container.querySelectorAll('.pill.warn').length).toBe(1);
  });
});
