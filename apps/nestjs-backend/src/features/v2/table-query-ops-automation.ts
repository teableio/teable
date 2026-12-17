import {
  executablePhase1RemediationKindValues,
  type ExecutablePhase1RemediationKind,
} from '@teable/v2-table-query-ops';
import { resolveTableQuerySearchVectorRuntimeMode } from './table-query-search-vector-runtime.service';
import { resolveBoolean } from './v2-config-parsers';

export const tableQueryOpsSearchMaintenanceEnv = 'V2_TABLE_QUERY_OPS_SEARCH_MAINTENANCE_ENABLED';

type ReadSetting = (name: string) => unknown;

export type AutomationConfig = {
  readonly enabled: boolean;
  readonly maintenanceOnly: boolean;
  readonly analysis: boolean;
  readonly creation: boolean;
  readonly repair: boolean;
  readonly reclaim: boolean;
  readonly worker: boolean;
  readonly shadow: boolean;
  readonly manual: boolean;
  readonly allowedKinds: readonly ExecutablePhase1RemediationKind[];
  readonly autoAcceptMode: 'off' | 'shadow' | 'auto';
};

const maintenanceKinds = [
  'rebuild_search_access_path',
  'rebuild_search_vector',
  'drop_search_access_path',
] as const;

const optionalSwitch = (value: unknown, fallback: boolean): boolean =>
  value == null || value === '' ? fallback : resolveBoolean(value);

const requestedMode = (value: unknown): AutomationConfig['autoAcceptMode'] | undefined => {
  if (value == null || value === '') return undefined;
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
  return normalized === 'auto' || normalized === 'off' ? normalized : 'shadow';
};

const readPermissions = (read: ReadSetting, enabled: boolean, maintenanceOnly: boolean) => {
  const mode = requestedMode(read('V2_TABLE_QUERY_OPS_AUTO_ACCEPT'));
  const searchRuntime =
    resolveTableQuerySearchVectorRuntimeMode(
      read('V2_TABLE_QUERY_OPS_SEARCH_ACCESS_PATH_RUNTIME') ??
        read('V2_TABLE_QUERY_OPS_SEARCH_VECTOR_RUNTIME')
    ) === 'auto';
  const create =
    enabled &&
    mode !== 'off' &&
    optionalSwitch(read('V2_TABLE_QUERY_OPS_AUTO_CREATE_ENABLED'), mode === 'auto');
  const repair = optionalSwitch(
    read('V2_TABLE_QUERY_OPS_AUTO_REPAIR_ENABLED'),
    maintenanceOnly || searchRuntime || mode === 'auto'
  );
  const reclaim = resolveBoolean(read('V2_TABLE_QUERY_OPS_AUTO_RECLAIM_ENABLED'));
  const manual = enabled && resolveBoolean(read('V2_TABLE_QUERY_OPS_ALLOW_MANUAL_INDEX_EXECUTION'));
  const analysis = enabled && resolveBoolean(read('V2_TABLE_QUERY_OPS_ANALYZER_ENABLED'));
  const requested = create || repair || reclaim;
  const worker =
    maintenanceOnly ||
    (enabled && optionalSwitch(read('V2_TABLE_QUERY_OPS_TASK_WORKER_ENABLED'), requested));
  return { mode, create, repair, reclaim, manual, analysis, worker };
};

const kindsWithoutOrdinaryRepair = executablePhase1RemediationKindValues.filter(
  (kind) => kind !== 'repair_index'
);

const allowedTaskKinds = (
  configured: unknown,
  enabled: boolean,
  maintenanceOnly: boolean,
  permissions: {
    mode?: AutomationConfig['autoAcceptMode'];
    create: boolean;
    repair: boolean;
    reclaim: boolean;
    manual: boolean;
  }
): AutomationConfig['allowedKinds'] => {
  const eligible = maintenanceOnly ? maintenanceKinds : kindsWithoutOrdinaryRepair;
  if (!enabled && !maintenanceOnly) return [];
  if (configured != null && configured !== '') {
    if (typeof configured !== 'string') return [];
    const kinds = new Set(configured.split(',').map((kind) => kind.trim()));
    return eligible.filter((kind) => kinds.has(kind));
  }
  if (maintenanceOnly || permissions.manual || permissions.create || permissions.mode === 'auto') {
    return eligible;
  }
  if (permissions.repair) return [...maintenanceKinds, 'manual_investigation'];
  if (permissions.reclaim) return ['drop_search_access_path', 'manual_investigation'];
  return ['manual_investigation'];
};

// The management API and every routed worker container must agree about these permissions.
export const resolveTableQueryOpsAutomation = (read: ReadSetting): AutomationConfig => {
  const enabled = resolveBoolean(read('V2_TABLE_QUERY_OPS_ENABLED'));
  const maintenanceOnly = !enabled && resolveBoolean(read(tableQueryOpsSearchMaintenanceEnv));
  const permissions = readPermissions(read, enabled, maintenanceOnly);
  const { worker, analysis } = permissions;
  const shadow = (enabled || maintenanceOnly) && permissions.mode === 'shadow';
  const allowedKinds = allowedTaskKinds(
    read('V2_TABLE_QUERY_OPS_ALLOWED_TASK_KINDS'),
    enabled,
    maintenanceOnly,
    permissions
  );
  const automatic = worker && !shadow;
  const creation =
    automatic &&
    permissions.create &&
    allowedKinds.some((kind) => kind.startsWith('create_') && kind !== 'create_search_access_path');
  const repair =
    automatic &&
    permissions.repair &&
    (allowedKinds.includes('rebuild_search_access_path') ||
      allowedKinds.includes('rebuild_search_vector'));
  const reclaim =
    automatic && permissions.reclaim && allowedKinds.includes('drop_search_access_path');
  const manual = permissions.manual && allowedKinds.includes('create_filter_index');
  const autoAcceptMode = shadow ? 'shadow' : creation ? 'auto' : 'off';
  return {
    enabled,
    maintenanceOnly,
    analysis,
    creation,
    repair,
    reclaim,
    worker,
    shadow,
    manual,
    allowedKinds,
    autoAcceptMode,
  };
};
