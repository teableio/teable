import { uuidV7Time, v2CoreTokens } from '@teable/v2-core';
import type { RecordInitiator } from '@teable/v2-core';
import { describe, expect, it, vi } from 'vitest';
import { V2ExecutionContextFactory } from './v2-execution-context.factory';

describe('V2ExecutionContextFactory trusted initiator propagation', () => {
  it.each<[string, RecordInitiator | undefined]>([
    ['appRobot', { type: 'appUser', id: 'apuStablePrincipal' }],
    ['automationRobot', { type: 'automation', id: 'wflStableWorkflow' }],
    ['aiRobot', { type: 'system', id: 'field-ai' }],
    ['usrActual', { type: 'user', id: 'usrActual' }],
    ['anonymous', undefined],
    ['appRobot', undefined],
  ])('keeps executor %s separate from its trusted initiator', async (executor, initiator) => {
    const values: Record<string, unknown> = {
      ['user.id']: executor,
      ['user.name']: 'Executor',
      ['user.email']: '',
      recordInitiator: initiator,
      audit: {
        operationId: 'operation-frozen',
        occurredAt: '2026-01-01T00:00:00.000Z',
        rootAction: 'table.record.update',
      },
    };
    const cls = { get: vi.fn((key: string) => values[key]), getId: () => 'requestId' };
    const tracer = {};
    const container = {
      isRegistered: () => false,
      resolve: (token: unknown) => (token === v2CoreTokens.tracer ? tracer : {}),
    };
    const factory = new V2ExecutionContextFactory(
      {} as never,
      cls as never,
      { t: () => '' } as never
    );
    const context = await factory.createContext(container as never);
    expect(context.actorId.toString()).toBe(executor);
    expect(context.initiator).toEqual(initiator);
    expect(context.operationAttribution).toMatchObject({
      operationId: 'operation-frozen',
      occurredAt: '2026-01-01T00:00:00.000Z',
      action: 'table.record.update',
    });
    expect(context).not.toHaveProperty('appId');
    expect(context.operationAttribution?.attributes).toEqual({});
  });

  it('starts a UUIDv7 operation for a command outside any audit operation', async () => {
    const values: Record<string, unknown> = { ['user.id']: 'usrActual' };
    const cls = { get: vi.fn((key: string) => values[key]), getId: () => 'requestId' };
    const container = { isRegistered: () => false, resolve: () => ({}) };
    const factory = new V2ExecutionContextFactory(
      {} as never,
      cls as never,
      { t: () => '' } as never
    );
    const context = await factory.createContext(container as never);
    const { operationId, occurredAt } = context.operationAttribution;
    expect(uuidV7Time(operationId)?.toISOString()).toBe(occurredAt);
    expect(context.operationAttribution).not.toHaveProperty('action');
  });

  it('freezes workflow provenance as scalar attributes before the request ends', async () => {
    const workflow = {
      workflowId: 'wfl_original',
      runId: 'run_original',
      actionId: 'action_original',
      workflowName: 'Original workflow',
      triggeredBy: 'usr_original',
    };
    const values: Record<string, unknown> = {
      ['user.id']: 'automationRobot',
      workflowContext: workflow,
    };
    const factory = new V2ExecutionContextFactory(
      {} as never,
      { get: (key: string) => values[key], getId: () => 'requestId' } as never,
      { t: () => '' } as never
    );
    const context = await factory.createContext({
      isRegistered: () => false,
      resolve: () => ({}),
    } as never);
    workflow.workflowId = 'wfl_later';
    workflow.runId = 'run_later';
    expect(context.operationAttribution?.attributes).toEqual({
      ['automation.workflowId']: 'wfl_original',
      ['automation.runId']: 'run_original',
      ['automation.actionId']: 'action_original',
      ['automation.workflowName']: 'Original workflow',
      ['automation.triggeredBy']: 'usr_original',
    });
    expect(Object.isFrozen(context.operationAttribution?.attributes)).toBe(true);
  });

  it('freezes only the bounded request origin for an import operation', async () => {
    const origin = {
      ip: '198.51.100.7',
      byApi: true,
      userAgent: 'origin-probe',
      referer: 'https://user:pass@example.test/base?token=secret#fragment',
      method: 'POST',
      path: '/api/import/bseProbe',
      via: 'app' as const,
      client: 'mobile/1.2.3',
      outOfContract: 'drop-me',
    };
    const values: Record<string, unknown> = {
      ['user.id']: 'usrActual',
      origin,
    };
    const factory = new V2ExecutionContextFactory(
      {} as never,
      { get: (key: string) => values[key], getId: () => 'requestId' } as never,
      { t: () => '' } as never
    );
    const context = await factory.createContext(
      {
        isRegistered: () => false,
        resolve: () => ({}),
      } as never,
      { captureAuditOrigin: true }
    );
    const attributes = context.operationAttribution?.attributes;
    expect(attributes).toMatchObject({
      ['origin.via']: 'app',
      ['origin.byApi']: true,
      ['origin.client']: 'mobile/1.2.3',
    });
    expect(JSON.parse(attributes?.['audit.origin'] as string)).toEqual({
      ip: '198.51.100.7',
      byApi: true,
      userAgent: 'origin-probe',
      referer: 'https://example.test/base',
      method: 'POST',
      path: '/api/import/bseProbe',
      via: 'app',
      client: 'mobile/1.2.3',
    });
  });

  it('caps the cleaned audit origin at complete UTF-16 characters and drops unparseable referrers', async () => {
    const pair = '\u{1F680}';
    const agentPrefix = 'u'.repeat(1023);
    const pathPrefix = `/api/${'p'.repeat(2041)}`;
    const values: Record<string, unknown> = {
      ['user.id']: 'usrActual',
      origin: {
        ip: '203.0.113.9',
        byApi: false,
        userAgent: `${agentPrefix}\u0001${pair}x`,
        referer: '/auth/reset-password?code=example',
        method: 'POST',
        path: `${pathPrefix}\u007F${pair}x`,
        via: 'app' as const,
        client: 'c'.repeat(200),
      },
    };
    const factory = new V2ExecutionContextFactory(
      {} as never,
      { get: (key: string) => values[key], getId: () => 'requestId' } as never,
      { t: () => '' } as never
    );
    const context = await factory.createContext(
      {
        isRegistered: () => false,
        resolve: () => ({}),
      } as never,
      { captureAuditOrigin: true }
    );
    expect(
      JSON.parse(context.operationAttribution?.attributes?.['audit.origin'] as string)
    ).toEqual({
      ip: '203.0.113.9',
      byApi: false,
      userAgent: agentPrefix,
      method: 'POST',
      path: `${pathPrefix}${pair}`,
      via: 'app',
      client: 'c'.repeat(128),
    });
  });

  it('redacts share links and replaces lone surrogates in the frozen origin', async () => {
    const values: Record<string, unknown> = {
      ['user.id']: 'usrActual',
      origin: {
        ip: '198.51.100.8',
        byApi: true,
        userAgent: 'ok\uD800bad',
        referer: 'https://example.test/share/shrSecret123/view?x=1',
        method: 'GET',
      },
    };
    const factory = new V2ExecutionContextFactory(
      {} as never,
      { get: (key: string) => values[key], getId: () => 'requestId' } as never,
      { t: () => '' } as never
    );
    const context = await factory.createContext(
      {
        isRegistered: () => false,
        resolve: () => ({}),
      } as never,
      { captureAuditOrigin: true }
    );
    expect(
      JSON.parse(context.operationAttribution?.attributes?.['audit.origin'] as string)
    ).toEqual({
      ip: '198.51.100.8',
      byApi: true,
      userAgent: 'ok\uFFFDbad',
      referer: 'https://example.test/share/[redacted]',
      method: 'GET',
    });
  });
});
