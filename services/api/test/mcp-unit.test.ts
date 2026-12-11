import { describe, expect, it } from 'vitest';
import { approvalSteps, enforcementMode, evaluateMcpTransition, inferOperation, inferRisk, mcpEventFor, slugFromKey } from '../src/domain/mcp/lifecycle.js';
import { mcpToolRef } from '../src/domain/mcp/service.js';

const facts = { ownerAssigned: true, endpointKnown: true, toolsCatalogued: 2, riskTier: 3, actorCanApprove: true, reason: 'x' };

describe('MCP server lifecycle', () => {
  it('needs an owner, an endpoint and catalogued tools to enter intake', () => {
    const r = evaluateMcpTransition('Discovered', 'submit', { ...facts, ownerAssigned: false, endpointKnown: false, toolsCatalogued: 0 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing).toEqual(['owner', 'endpoint URL', 'at least one catalogued tool']);
    expect(evaluateMcpTransition('Rejected', 'submit', facts)).toEqual({ ok: true, to: 'Intake', event: 'submit' });
    expect(evaluateMcpTransition('Approved', 'submit', facts).ok).toBe(false);
  });

  it('only offers suspend, restrict, reinstate and retire as direct moves, with a reason and an approver', () => {
    expect(mcpEventFor('Intake', 'Approved')).toBeUndefined();
    expect(mcpEventFor('Approved', 'Suspended')).toBe('suspend');
    expect(mcpEventFor('Suspended', 'Approved')).toBe('reinstate');
    expect(mcpEventFor('Restricted', 'Approved')).toBe('lift_restriction');
    expect(evaluateMcpTransition('Approved', 'suspend', { ...facts, reason: '' }).ok).toBe(false);
    const r = evaluateMcpTransition('Approved', 'suspend', { ...facts, actorCanApprove: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.missing).toEqual(['governance or security role']);
    expect(evaluateMcpTransition('Retired', 'retire', facts).ok).toBe(false);
  });

  it('routes tier 1 and 2 through security and governance', () => {
    expect(approvalSteps(1).map((s) => s.role)).toEqual(['security_analyst', 'governance_lead']);
    expect(approvalSteps(4).map((s) => s.role)).toEqual(['governance_lead']);
  });

  it('classifies tools from annotations first, then the verb in the name', () => {
    expect(inferOperation('search_issues')).toBe('read');
    expect(inferOperation('createIssue')).toBe('write');
    expect(inferOperation('repo.delete')).toBe('write');
    expect(inferOperation('get-settings')).toBe('read');
    expect(inferOperation('run_query', { readOnlyHint: true })).toBe('read');
    expect(inferOperation('lookup', { destructiveHint: true })).toBe('write');
    expect(inferRisk('write', { destructiveHint: true })).toBe('high');
    expect(inferRisk('read')).toBe('low');
  });

  it('normalises server keys and tool references', () => {
    expect(slugFromKey('https://mcp.github.com/v1/server')).toBe('github-server');
    expect(slugFromKey('files.corp.example')).toBe('files-corp-example');
    expect(slugFromKey('  ServiceNow MCP ')).toBe('servicenow-mcp');
    expect(mcpToolRef('mcp:slack/post_message')).toEqual({ server: 'slack', tool: 'post_message' });
    expect(mcpToolRef('github.create_issue')).toEqual({ server: 'github', tool: 'create_issue' });
    expect(mcpToolRef('plain')).toBeNull();
    expect(enforcementMode(undefined)).toBe('enforce');
    expect(enforcementMode('monitor')).toBe('monitor');
  });
});
