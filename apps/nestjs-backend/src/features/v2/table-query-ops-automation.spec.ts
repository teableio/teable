import { describe, expect, it } from 'vitest';
import { resolveTableQueryOpsAutomation } from './table-query-ops-automation';

const resolve = (settings: Record<string, string>) =>
  resolveTableQueryOpsAutomation((name) => settings[name]);

const enabled = { V2_TABLE_QUERY_OPS_ENABLED: 'true' };

describe('resolveTableQueryOpsAutomation', () => {
  it.each(['shadow', '  SHADOW ', 'invalid'])('vetoes every automatic write in %s mode', (mode) => {
    const config = resolve({
      ...enabled,
      V2_TABLE_QUERY_OPS_AUTO_ACCEPT: mode,
      V2_TABLE_QUERY_OPS_ANALYZER_ENABLED: 'true',
      V2_TABLE_QUERY_OPS_AUTO_CREATE_ENABLED: 'true',
      V2_TABLE_QUERY_OPS_AUTO_REPAIR_ENABLED: 'true',
      V2_TABLE_QUERY_OPS_AUTO_RECLAIM_ENABLED: 'true',
      V2_TABLE_QUERY_OPS_ALLOW_MANUAL_INDEX_EXECUTION: 'true',
    });
    expect(config).toMatchObject({
      analysis: true,
      creation: false,
      repair: false,
      reclaim: false,
      manual: true,
      shadow: true,
      autoAcceptMode: 'shadow',
    });
  });

  it('supports analysis alone and does not infer reclaim from any other permission', () => {
    expect(resolve({ ...enabled, V2_TABLE_QUERY_OPS_ANALYZER_ENABLED: 'true' })).toMatchObject({
      analysis: true,
      shadow: false,
      autoAcceptMode: 'off',
      worker: false,
      creation: false,
      repair: false,
      reclaim: false,
    });
    expect(resolve({ ...enabled, V2_TABLE_QUERY_OPS_AUTO_ACCEPT: 'auto' })).toMatchObject({
      worker: true,
      creation: true,
      reclaim: false,
    });
  });

  it.each([
    ['AUTO_CREATE_ENABLED', true, false, false],
    ['AUTO_REPAIR_ENABLED', false, true, false],
    ['AUTO_RECLAIM_ENABLED', false, false, true],
  ] as const)('supports %s independently of analysis', (flag, creation, repair, reclaim) => {
    const config = resolve({ ...enabled, [`V2_TABLE_QUERY_OPS_${flag}`]: 'true' });
    expect(config).toMatchObject({ analysis: false, creation, repair, reclaim, worker: true });
  });

  it('prevents acceptance, repair and grace transitions with no automatic consumer', () => {
    const config = resolve({
      ...enabled,
      V2_TABLE_QUERY_OPS_ANALYZER_ENABLED: 'true',
      V2_TABLE_QUERY_OPS_AUTO_ACCEPT: 'auto',
      V2_TABLE_QUERY_OPS_AUTO_RECLAIM_ENABLED: 'true',
      V2_TABLE_QUERY_OPS_TASK_WORKER_ENABLED: 'false',
      V2_TABLE_QUERY_OPS_ALLOW_MANUAL_INDEX_EXECUTION: 'true',
    });
    expect(config).toMatchObject({
      worker: false,
      analysis: true,
      creation: false,
      repair: false,
      reclaim: false,
      manual: true,
      autoAcceptMode: 'off',
    });
  });

  it('keeps manual deployments operative when automatic settings are absent or empty', () => {
    const config = resolve({
      ...enabled,
      V2_TABLE_QUERY_OPS_ALLOW_MANUAL_INDEX_EXECUTION: 'true',
      V2_TABLE_QUERY_OPS_AUTO_ACCEPT: '',
      V2_TABLE_QUERY_OPS_ALLOWED_TASK_KINDS: '',
    });
    expect(config).toMatchObject({
      manual: true,
      shadow: false,
      worker: false,
      creation: false,
      repair: false,
      reclaim: false,
    });
  });

  it.each([
    ['create_filter_index', true, false],
    ['create_search_access_path', false, false],
    ['rebuild_search_access_path', false, true],
    ['rebuild_search_vector', false, true],
    ['manual_investigation', false, false],
    ['repair_index', false, false],
  ] as const)('reports only usable automation for %s', (kind, creation, repair) => {
    const config = resolve({
      ...enabled,
      V2_TABLE_QUERY_OPS_AUTO_ACCEPT: 'auto',
      V2_TABLE_QUERY_OPS_AUTO_REPAIR_ENABLED: 'true',
      V2_TABLE_QUERY_OPS_ALLOWED_TASK_KINDS: kind,
    });
    expect(config).toMatchObject({
      creation,
      repair,
      autoAcceptMode: creation ? 'auto' : 'off',
      reclaim: false,
    });
    expect(config.allowedKinds).not.toContain('repair_index');
  });

  it('honors the allowlist without expanding the maintenance-only scope', () => {
    expect(
      resolve({
        V2_TABLE_QUERY_OPS_SEARCH_MAINTENANCE_ENABLED: 'true',
        V2_TABLE_QUERY_OPS_ALLOWED_TASK_KINDS: 'create_filter_index,drop_search_access_path',
      })
    ).toMatchObject({
      allowedKinds: ['drop_search_access_path'],
      creation: false,
      repair: false,
      reclaim: false,
    });
  });

  it('does not expand an invalid allowlist to default permissions', () => {
    const config = resolve({
      ...enabled,
      V2_TABLE_QUERY_OPS_AUTO_RECLAIM_ENABLED: 'true',
      V2_TABLE_QUERY_OPS_ALLOW_MANUAL_INDEX_EXECUTION: 'true',
      V2_TABLE_QUERY_OPS_ALLOWED_TASK_KINDS: 'invalid',
    });
    expect(config).toMatchObject({ allowedKinds: [], reclaim: false, manual: false });
  });

  it('limits maintenance-only deployments to repair unless explicitly authorized', () => {
    const settings = {
      V2_TABLE_QUERY_OPS_SEARCH_MAINTENANCE_ENABLED: 'true',
      V2_TABLE_QUERY_OPS_ALLOW_MANUAL_INDEX_EXECUTION: 'true',
      V2_TABLE_QUERY_OPS_AUTO_ACCEPT: 'auto',
    };
    expect(resolve(settings)).toMatchObject({
      enabled: false,
      maintenanceOnly: true,
      worker: true,
      repair: true,
      reclaim: false,
      creation: false,
      manual: false,
      analysis: false,
    });
    expect(resolve({ ...settings, V2_TABLE_QUERY_OPS_AUTO_ACCEPT: 'shadow' })).toMatchObject({
      shadow: true,
      repair: false,
      reclaim: false,
    });
  });
});
