import * as Schema from 'effect/Schema';
import type { EntityDef, RoutineDef, WorkflowDef } from './dsl';
import { extractQueryParamsFromStruct } from './schema-ast';
import {
  DomainCompileError,
  type AggregateFunc,
  type FieldRef,
  type QueryParamIR,
  type QueryPredicateIR,
} from './types';

// ---------------------------------------------------------------------------
// Shared Logical Ref & Binding Types for Platform Assets
// ---------------------------------------------------------------------------

export type QueryLibraryTableRef = {
  readonly _kind: 'QueryLibraryTableRef';
  readonly entity: string;
};

export type QueryLibraryFieldRef = {
  readonly _kind: 'QueryLibraryFieldRef';
  readonly entity: string;
  readonly field: string;
};

export type QueryLibrarySourceRef = {
  readonly _kind: 'QueryLibrarySourceRef';
  readonly queryName: string;
  readonly revision?: number;
};

export type QueryLibraryParameterRef = {
  readonly type: 'parameter';
  readonly name: string;
};

export type QueryLibraryEntityTarget = EntityDef | string | QueryLibraryTableRef;

export type QueryLibraryFieldTarget =
  | FieldRef
  | QueryLibraryFieldRef
  | readonly [EntityDef | string, string];

export type QueryLibraryDefinitionValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | EntityDef
  | FieldRef
  | QueryLibraryTableRef
  | QueryLibraryFieldRef
  | QueryLibrarySourceRef
  | QueryLibraryParameterRef
  | ReadonlyArray<QueryLibraryDefinitionValue>
  | { readonly [key: string]: QueryLibraryDefinitionValue };

export type QueryLibraryDefinitionObject = {
  readonly [key: string]: QueryLibraryDefinitionValue;
};

export type QueryLibraryParamMap<P extends Record<string, Schema.Top>> = {
  readonly [K in keyof P & string]: QueryLibraryParameterRef;
};

export type QueryLibraryDefinitionContext<
  P extends Record<string, Schema.Top> = Record<string, Schema.Top>,
> = {
  readonly params: QueryLibraryParamMap<P>;
  table(entity: EntityDef | string): QueryLibraryTableRef;
  field(fieldRef: FieldRef): QueryLibraryFieldRef;
  field<E extends EntityDef>(
    entity: E,
    fieldName: keyof E['fields'] & string
  ): QueryLibraryFieldRef;
  field(entity: string, fieldName: string): QueryLibraryFieldRef;
  param(name: string): QueryLibraryParameterRef;
  source(query: QueryLibraryDef | string, revision?: number): QueryLibrarySourceRef;
};

export type CompiledQueryLibraryIR = {
  readonly name: string;
  readonly params: ReadonlyArray<QueryParamIR>;
  readonly definition: Readonly<Record<string, unknown>>;
  readonly summary?: string;
  readonly examples?: ReadonlyArray<string>;
  readonly parameterNotes?: Readonly<Record<string, string>>;
  readonly changeNote?: string;
  readonly share: boolean;
};

export type QueryLibraryDefinitionFn<P extends Record<string, Schema.Top>> = {
  bivarianceHack(ctx: QueryLibraryDefinitionContext<P>): QueryLibraryDefinitionObject;
}['bivarianceHack'];

export type QueryLibrarySpec<P extends Record<string, Schema.Top> = Record<string, Schema.Top>> = {
  readonly params?: Schema.Struct<P> | P;
  readonly definition: QueryLibraryDefinitionObject | QueryLibraryDefinitionFn<P>;
  readonly summary?: string;
  readonly examples?: ReadonlyArray<string>;
  readonly parameterNotes?: Readonly<Record<string, string>>;
  readonly changeNote?: string;
  readonly share?: boolean;
};

export type QueryLibraryDef<
  Name extends string = string,
  P extends Record<string, Schema.Top> = Record<string, Schema.Top>,
> = {
  readonly _kind: 'QueryLibrary';
  readonly name: Name;
  readonly paramsSchema?: Schema.Struct<P>;
  readonly params: ReadonlyArray<QueryParamIR>;
  readonly definition: Readonly<Record<string, unknown>>;
  readonly summary?: string;
  readonly examples?: ReadonlyArray<string>;
  readonly parameterNotes?: Readonly<Record<string, string>>;
  readonly changeNote?: string;
  readonly share: boolean;
  readonly toIR: () => CompiledQueryLibraryIR;
};

// ---------------------------------------------------------------------------
// Query Library Helpers & DSL
// ---------------------------------------------------------------------------

export function isQueryLibraryTableRef(value: unknown): value is QueryLibraryTableRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'QueryLibraryTableRef'
  );
}

export function isQueryLibraryFieldRef(value: unknown): value is QueryLibraryFieldRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'QueryLibraryFieldRef'
  );
}

export function isQueryLibrarySourceRef(value: unknown): value is QueryLibrarySourceRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'QueryLibrarySourceRef'
  );
}

function isEntityDefLike(value: unknown): value is EntityDef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'Entity' &&
    'name' in value &&
    typeof value.name === 'string'
  );
}

function isFieldRefLike(value: unknown): value is FieldRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__entity' in value &&
    typeof value.__entity === 'string' &&
    '__field' in value &&
    typeof value.__field === 'string'
  );
}

function isQueryLibraryDefLike(value: unknown): value is QueryLibraryDef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_kind' in value &&
    value._kind === 'QueryLibrary' &&
    'name' in value &&
    typeof value.name === 'string'
  );
}

function normalizeQueryLibraryValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => normalizeQueryLibraryValue(item));
  }
  if (isQueryLibraryTableRef(value)) {
    return { _kind: 'QueryLibraryTableRef', entity: value.entity };
  }
  if (isQueryLibraryFieldRef(value)) {
    return { _kind: 'QueryLibraryFieldRef', entity: value.entity, field: value.field };
  }
  if (isQueryLibrarySourceRef(value)) {
    return {
      _kind: 'QueryLibrarySourceRef',
      queryName: value.queryName,
      ...(value.revision !== undefined ? { revision: value.revision } : {}),
    };
  }
  if (isEntityDefLike(value)) {
    return { _kind: 'QueryLibraryTableRef', entity: value.name };
  }
  if (isFieldRefLike(value)) {
    return { _kind: 'QueryLibraryFieldRef', entity: value.__entity, field: value.__field };
  }
  if (isQueryLibraryDefLike(value)) {
    return { _kind: 'QueryLibrarySourceRef', queryName: value.name };
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    const entryVal: unknown = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (entryVal !== undefined) {
      out[key] = normalizeQueryLibraryValue(entryVal);
    }
  }
  return out;
}

function normalizeQueryLibraryRecord(
  record: QueryLibraryDefinitionObject
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (v !== undefined) {
      out[k] = normalizeQueryLibraryValue(v);
    }
  }
  return out;
}

function makeTableRef(entity: EntityDef | string): QueryLibraryTableRef {
  return {
    _kind: 'QueryLibraryTableRef',
    entity: typeof entity === 'string' ? entity : entity.name,
  };
}

function makeFieldRefToken(fieldRef: FieldRef): QueryLibraryFieldRef;
function makeFieldRefToken<E extends EntityDef>(
  entity: E,
  fieldName: keyof E['fields'] & string
): QueryLibraryFieldRef;
function makeFieldRefToken(entity: string, fieldName: string): QueryLibraryFieldRef;
function makeFieldRefToken(
  entityOrField: FieldRef | EntityDef | string,
  fieldName?: string
): QueryLibraryFieldRef {
  if (isFieldRefLike(entityOrField)) {
    return {
      _kind: 'QueryLibraryFieldRef',
      entity: entityOrField.__entity,
      field: entityOrField.__field,
    };
  }
  const entityName = typeof entityOrField === 'string' ? entityOrField : entityOrField.name;
  if (!fieldName) {
    throw new DomainCompileError([
      {
        code: 'INVALID_QUERY_LIBRARY_FIELD',
        path: 'QueryLibrary.field',
        message: `QueryLibrary.field('${entityName}', fieldName) requires a fieldName`,
      },
    ]);
  }
  return {
    _kind: 'QueryLibraryFieldRef',
    entity: entityName,
    field: fieldName,
  };
}

function makeParamRef(name: string): QueryLibraryParameterRef {
  return { type: 'parameter', name };
}

function makeSourceRef(query: QueryLibraryDef | string, revision?: number): QueryLibrarySourceRef {
  return {
    _kind: 'QueryLibrarySourceRef',
    queryName: typeof query === 'string' ? query : query.name,
    ...(revision !== undefined ? { revision } : {}),
  };
}

function isSchemaStruct<P extends Record<string, Schema.Top>>(
  value: Schema.Struct<P> | P
): value is Schema.Struct<P> {
  return Schema.isSchema(value) && 'fields' in value;
}

function resolveParamsStruct<P extends Record<string, Schema.Top>>(
  raw: Schema.Struct<P> | P | undefined
): Schema.Struct<P> | undefined {
  if (!raw) return undefined;
  if (isSchemaStruct(raw)) {
    return raw;
  }
  return Schema.Struct(raw);
}

export const QueryLibrary = {
  table: makeTableRef,
  field: makeFieldRefToken,
  param: makeParamRef,
  source: makeSourceRef,

  define<Name extends string, P extends Record<string, Schema.Top> = Record<string, Schema.Top>>(
    name: Name,
    spec: QueryLibrarySpec<P>
  ): QueryLibraryDef<string, P> {
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new DomainCompileError([
        {
          code: 'INVALID_QUERY_LIBRARY_NAME',
          path: 'QueryLibrary.define',
          message: 'QueryLibrary.define requires a non-empty name',
        },
      ]);
    }

    const paramsSchema = resolveParamsStruct(spec.params);
    const params: ReadonlyArray<QueryParamIR> = paramsSchema
      ? extractQueryParamsFromStruct(paramsSchema)
      : [];

    const paramProxyTarget: Record<string, QueryLibraryParameterRef> = {};
    const paramProxy = new Proxy(paramProxyTarget, {
      get(_target, prop) {
        if (typeof prop === 'string') {
          return makeParamRef(prop);
        }
        return undefined;
      },
    });

    const ctx: QueryLibraryDefinitionContext<Record<string, Schema.Top>> = {
      params: paramProxy,
      table: makeTableRef,
      field: makeFieldRefToken,
      param: makeParamRef,
      source: makeSourceRef,
    };

    const rawDefinition =
      typeof spec.definition === 'function'
        ? (() => {
            const defFn: QueryLibraryDefinitionFn<Record<string, Schema.Top>> = spec.definition;
            return defFn(ctx);
          })()
        : spec.definition;
    const normalizedDefinition = normalizeQueryLibraryRecord(rawDefinition);

    const share = Boolean(spec.share);
    const examples = spec.examples ? [...spec.examples] : undefined;
    const parameterNotes = spec.parameterNotes ? { ...spec.parameterNotes } : undefined;

    const toIR = (): CompiledQueryLibraryIR => ({
      name: trimmedName,
      params,
      definition: normalizedDefinition,
      ...(spec.summary !== undefined ? { summary: spec.summary } : {}),
      ...(examples !== undefined ? { examples } : {}),
      ...(parameterNotes !== undefined ? { parameterNotes } : {}),
      ...(spec.changeNote !== undefined ? { changeNote: spec.changeNote } : {}),
      share,
    });

    return {
      _kind: 'QueryLibrary',
      name: trimmedName,
      ...(paramsSchema ? { paramsSchema } : {}),
      params,
      definition: normalizedDefinition,
      ...(spec.summary !== undefined ? { summary: spec.summary } : {}),
      ...(examples !== undefined ? { examples } : {}),
      ...(parameterNotes !== undefined ? { parameterNotes } : {}),
      ...(spec.changeNote !== undefined ? { changeNote: spec.changeNote } : {}),
      share,
      toIR,
    };
  },
};

// ---------------------------------------------------------------------------
// Native Dashboard DSL
// ---------------------------------------------------------------------------

export type DashboardWidgetPluginType = 'chart' | 'metric' | 'table';

export type DashboardChartType = 'bar' | 'line' | 'pie' | 'area' | 'table' | 'metric';

export type DashboardGridLayout = {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
};

export type DashboardAxisBindingIR = {
  readonly field: string;
  readonly alias?: string;
  readonly displayType?: 'bar' | 'line' | 'area' | 'pie';
  readonly position?: 'auto' | 'left' | 'right';
};

export type DashboardMetricBindingIR = {
  readonly field?: string;
  readonly func: AggregateFunc;
  readonly alias: string;
  readonly label?: string;
};

export type DashboardColumnBindingIR = {
  readonly field: string;
  readonly alias?: string;
  readonly label?: string;
};

export type DashboardSortBindingIR = {
  readonly field: string;
  readonly order: 'asc' | 'desc';
};

export type CompiledDashboardWidgetIR = {
  readonly name: string;
  readonly pluginType: DashboardWidgetPluginType;
  readonly pluginId?: string;
  readonly chartType: DashboardChartType;
  readonly entity: string;
  readonly xAxis?: ReadonlyArray<DashboardAxisBindingIR>;
  readonly yAxis?: ReadonlyArray<DashboardAxisBindingIR>;
  readonly columns?: ReadonlyArray<DashboardColumnBindingIR>;
  readonly metrics?: ReadonlyArray<DashboardMetricBindingIR>;
  readonly groupBy?: ReadonlyArray<string>;
  readonly filter?: ReadonlyArray<QueryPredicateIR>;
  readonly sort?: ReadonlyArray<DashboardSortBindingIR>;
  readonly limit?: number;
  readonly layout?: DashboardGridLayout;
  readonly config?: Readonly<Record<string, unknown>>;
};

export type CompiledDashboardIR = {
  readonly name: string;
  readonly description?: string;
  readonly widgets: ReadonlyArray<CompiledDashboardWidgetIR>;
};

export type DashboardFieldTarget<E extends EntityDef = EntityDef> =
  | FieldRef
  | (keyof E['fields'] & string)
  | (string & Record<never, never>);

export type DashboardAxisSpec<E extends EntityDef = EntityDef> = {
  readonly field: DashboardFieldTarget<E>;
  readonly alias?: string;
  readonly displayType?: 'bar' | 'line' | 'area' | 'pie';
  readonly position?: 'auto' | 'left' | 'right';
};

export type DashboardMetricSpec<E extends EntityDef = EntityDef> = {
  readonly field?: DashboardFieldTarget<E>;
  readonly func: AggregateFunc;
  readonly alias?: string;
  readonly label?: string;
};

export type DashboardColumnSpec<E extends EntityDef = EntityDef> = {
  readonly field: DashboardFieldTarget<E>;
  readonly alias?: string;
  readonly label?: string;
};

export type DashboardSortSpec<E extends EntityDef = EntityDef> = {
  readonly field: DashboardFieldTarget<E>;
  readonly order: 'asc' | 'desc';
};

export type DashboardWidgetFilterFn<E extends EntityDef = EntityDef> = {
  bivarianceHack(f: E['f'], entity: E): QueryPredicateIR | ReadonlyArray<QueryPredicateIR>;
}['bivarianceHack'];

export type DashboardWidgetSpec<E extends EntityDef = EntityDef> = {
  readonly name: string;
  readonly pluginType: DashboardWidgetPluginType;
  readonly pluginId?: string;
  readonly chartType?: DashboardChartType;
  readonly entity: E | string;
  readonly xAxis?:
    | DashboardFieldTarget<E>
    | DashboardAxisSpec<E>
    | ReadonlyArray<DashboardFieldTarget<E> | DashboardAxisSpec<E>>;
  readonly yAxis?:
    | DashboardFieldTarget<E>
    | DashboardAxisSpec<E>
    | ReadonlyArray<DashboardFieldTarget<E> | DashboardAxisSpec<E>>;
  readonly columns?: ReadonlyArray<DashboardFieldTarget<E> | DashboardColumnSpec<E>>;
  readonly metric?: DashboardMetricSpec<E>;
  readonly metrics?: ReadonlyArray<DashboardMetricSpec<E>>;
  readonly groupBy?: ReadonlyArray<DashboardFieldTarget<E>>;
  readonly filter?: ReadonlyArray<QueryPredicateIR> | DashboardWidgetFilterFn<E>;
  readonly sort?: ReadonlyArray<DashboardSortSpec<E>>;
  readonly limit?: number;
  readonly layout?: DashboardGridLayout;
  readonly config?: Readonly<Record<string, unknown>>;
};

export type DashboardSpec = {
  readonly description?: string;
  readonly widgets: ReadonlyArray<DashboardWidgetSpec>;
};

export type DashboardDef<Name extends string = string> = {
  readonly _kind: 'Dashboard';
  readonly name: Name;
  readonly description?: string;
  readonly widgets: ReadonlyArray<CompiledDashboardWidgetIR>;
  readonly toIR: () => CompiledDashboardIR;
};

function resolveDashboardFieldName(input: FieldRef | string): string {
  return isFieldRefLike(input) ? input.__field : input;
}

function normalizeAxisList<E extends EntityDef>(
  raw: DashboardWidgetSpec<E>['xAxis']
): ReadonlyArray<DashboardAxisBindingIR> | undefined {
  if (raw === undefined) return undefined;
  const arr = Array.isArray(raw) ? raw : [raw];
  return arr.map((item) => {
    if (typeof item === 'string' || isFieldRefLike(item)) {
      return { field: resolveDashboardFieldName(item) };
    }
    return {
      field: resolveDashboardFieldName(item.field),
      ...(item.alias ? { alias: item.alias } : {}),
      ...(item.displayType ? { displayType: item.displayType } : {}),
      ...(item.position ? { position: item.position } : {}),
    };
  });
}

function normalizeColumnList<E extends EntityDef>(
  raw: DashboardWidgetSpec<E>['columns']
): ReadonlyArray<DashboardColumnBindingIR> | undefined {
  if (!raw) return undefined;
  return raw.map((item) => {
    if (typeof item === 'string' || isFieldRefLike(item)) {
      return { field: resolveDashboardFieldName(item) };
    }
    return {
      field: resolveDashboardFieldName(item.field),
      ...(item.alias ? { alias: item.alias } : {}),
      ...(item.label ? { label: item.label } : {}),
    };
  });
}

function normalizeMetricsList<E extends EntityDef>(
  single: DashboardMetricSpec<E> | undefined,
  many: ReadonlyArray<DashboardMetricSpec<E>> | undefined
): ReadonlyArray<DashboardMetricBindingIR> | undefined {
  const combined = [...(single ? [single] : []), ...(many ?? [])];
  if (combined.length === 0) return undefined;
  return combined.map((m) => {
    const field = m.field !== undefined ? resolveDashboardFieldName(m.field) : undefined;
    const alias = m.alias ?? (field ? `${m.func}_${field}` : m.func);
    return {
      ...(field ? { field } : {}),
      func: m.func,
      alias,
      ...(m.label ? { label: m.label } : {}),
    };
  });
}

function isPredicateArray(
  value: QueryPredicateIR | ReadonlyArray<QueryPredicateIR>
): value is ReadonlyArray<QueryPredicateIR> {
  return Array.isArray(value);
}

function normalizeWidgetFilter<E extends EntityDef>(
  entity: E | string,
  filter: DashboardWidgetSpec<E>['filter']
): ReadonlyArray<QueryPredicateIR> | undefined {
  if (!filter) return undefined;
  if (typeof filter === 'function') {
    if (typeof entity === 'string') {
      throw new DomainCompileError([
        {
          code: 'INVALID_DASHBOARD_WIDGET_FILTER',
          path: 'Dashboard.widget.filter',
          message: `Dashboard widget filter callback requires an EntityDef (not string '${entity}')`,
        },
      ]);
    }
    const result = filter(entity.f, entity);
    return isPredicateArray(result) ? [...result] : [result];
  }
  return [...filter];
}

function defaultChartTypeForPlugin(pluginType: DashboardWidgetPluginType): DashboardChartType {
  if (pluginType === 'metric') return 'metric';
  if (pluginType === 'table') return 'table';
  return 'bar';
}

function normalizeWidgetOptionalFields<E extends EntityDef>(spec: DashboardWidgetSpec<E>) {
  const xAxis = normalizeAxisList(spec.xAxis);
  const yAxis = normalizeAxisList(spec.yAxis);
  const columns = normalizeColumnList(spec.columns);
  const metrics = normalizeMetricsList(spec.metric, spec.metrics);
  const groupBy = spec.groupBy?.map((g) => resolveDashboardFieldName(g));
  const filter = normalizeWidgetFilter(spec.entity, spec.filter);
  const sort = spec.sort?.map((s) => ({
    field: resolveDashboardFieldName(s.field),
    order: s.order,
  }));

  return {
    ...(xAxis ? { xAxis } : {}),
    ...(yAxis ? { yAxis } : {}),
    ...(columns ? { columns } : {}),
    ...(metrics ? { metrics } : {}),
    ...(groupBy ? { groupBy } : {}),
    ...(filter ? { filter } : {}),
    ...(sort ? { sort } : {}),
  };
}

function compileWidgetSpec<E extends EntityDef>(
  spec: DashboardWidgetSpec<E>
): CompiledDashboardWidgetIR {
  const widgetName = spec.name.trim();
  if (!widgetName) {
    throw new DomainCompileError([
      {
        code: 'INVALID_DASHBOARD_WIDGET_NAME',
        path: 'Dashboard.widget',
        message: 'Dashboard widget requires a non-empty name',
      },
    ]);
  }
  const entityName = typeof spec.entity === 'string' ? spec.entity : spec.entity.name;

  return {
    name: widgetName,
    pluginType: spec.pluginType,
    ...(spec.pluginId ? { pluginId: spec.pluginId } : {}),
    chartType: spec.chartType ?? defaultChartTypeForPlugin(spec.pluginType),
    entity: entityName,
    ...normalizeWidgetOptionalFields(spec),
    ...(spec.limit !== undefined ? { limit: spec.limit } : {}),
    ...(spec.layout ? { layout: { ...spec.layout } } : {}),
    ...(spec.config ? { config: { ...spec.config } } : {}),
  };
}

export const Dashboard = {
  define<Name extends string>(name: Name, spec: DashboardSpec): DashboardDef<string> {
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new DomainCompileError([
        {
          code: 'INVALID_DASHBOARD_NAME',
          path: 'Dashboard.define',
          message: 'Dashboard.define requires a non-empty name',
        },
      ]);
    }
    const widgets = spec.widgets.map((w) => compileWidgetSpec(w));
    const toIR = (): CompiledDashboardIR => ({
      name: trimmedName,
      ...(spec.description !== undefined ? { description: spec.description } : {}),
      widgets,
    });
    return {
      _kind: 'Dashboard',
      name: trimmedName,
      ...(spec.description !== undefined ? { description: spec.description } : {}),
      widgets,
      toIR,
    };
  },

  chart<E extends EntityDef>(
    name: string,
    spec: Omit<DashboardWidgetSpec<E>, 'name' | 'pluginType'>
  ): DashboardWidgetSpec<E> {
    return { ...spec, name, pluginType: 'chart' };
  },

  metric<E extends EntityDef>(
    name: string,
    spec: Omit<DashboardWidgetSpec<E>, 'name' | 'pluginType'>
  ): DashboardWidgetSpec<E> {
    return { ...spec, name, pluginType: 'metric', chartType: spec.chartType ?? 'metric' };
  },

  table<E extends EntityDef>(
    name: string,
    spec: Omit<DashboardWidgetSpec<E>, 'name' | 'pluginType'>
  ): DashboardWidgetSpec<E> {
    return { ...spec, name, pluginType: 'table', chartType: spec.chartType ?? 'table' };
  },
};

// ---------------------------------------------------------------------------
// Base Folders DSL
// ---------------------------------------------------------------------------

export type FolderLeafKind = 'entity' | 'workflow' | 'routine' | 'dashboard' | 'app';

export type FolderExplicitRef = {
  readonly kind: FolderLeafKind;
  readonly name: string;
};

export type FolderItemSpec =
  | EntityDef
  | WorkflowDef
  | RoutineDef
  | DashboardDef
  | FolderDef
  | FolderExplicitRef;

export type CompiledFolderItemIR =
  | { readonly kind: FolderLeafKind; readonly name: string }
  | { readonly kind: 'folder'; readonly folder: CompiledFolderIR };

export type CompiledFolderIR = {
  readonly name: string;
  readonly icon?: string;
  readonly description?: string;
  readonly items: ReadonlyArray<CompiledFolderItemIR>;
};

export type FolderOptions = {
  readonly icon?: string;
  readonly description?: string;
};

export type FolderDef<Name extends string = string> = {
  readonly _kind: 'Folder';
  readonly name: Name;
  readonly icon?: string;
  readonly description?: string;
  readonly items: ReadonlyArray<CompiledFolderItemIR>;
  readonly toIR: () => CompiledFolderIR;
};

function normalizeFolderItem(item: FolderItemSpec): CompiledFolderItemIR {
  if ('kind' in item) {
    return { kind: item.kind, name: item.name };
  }
  switch (item._kind) {
    case 'Entity':
      return { kind: 'entity', name: item.name };
    case 'Workflow':
      return { kind: 'workflow', name: item.name };
    case 'Routine':
      return { kind: 'routine', name: item.name };
    case 'Dashboard':
      return { kind: 'dashboard', name: item.name };
    case 'Folder':
      return { kind: 'folder', folder: item.toIR() };
  }
}

export const Folder = {
  define<Name extends string>(
    name: Name,
    items: ReadonlyArray<FolderItemSpec>,
    opts?: FolderOptions
  ): FolderDef<string> {
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new DomainCompileError([
        {
          code: 'INVALID_FOLDER_NAME',
          path: 'Folder.define',
          message: 'Folder.define requires a non-empty name',
        },
      ]);
    }
    const compiledItems = items.map(normalizeFolderItem);
    const toIR = (): CompiledFolderIR => ({
      name: trimmedName,
      ...(opts?.icon !== undefined ? { icon: opts.icon } : {}),
      ...(opts?.description !== undefined ? { description: opts.description } : {}),
      items: compiledItems,
    });
    return {
      _kind: 'Folder',
      name: trimmedName,
      ...(opts?.icon !== undefined ? { icon: opts.icon } : {}),
      ...(opts?.description !== undefined ? { description: opts.description } : {}),
      items: compiledItems,
      toIR,
    };
  },
};

// ---------------------------------------------------------------------------
// Declarative Secrets & Integrations DSL (ZERO plaintext secrets)
// ---------------------------------------------------------------------------

/** Matches `ENV_VARIABLE_KEY_SOURCE` in `@teable/openapi-ee` (`^[A-Z][A-Z0-9_]{0,63}$`). */
export const SECRET_ALIAS_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

export type SecretScope = 'user' | 'app' | 'automation' | 'routine';

export type SecretRefOptions = {
  readonly description?: string;
  readonly required?: boolean;
  readonly scope?: SecretScope;
  readonly resourceName?: string;
};

export type CompiledSecretRefIR = {
  readonly alias: string;
  readonly description?: string;
  readonly required: boolean;
  readonly scope: SecretScope;
  readonly resourceName?: string;
};

export type SecretRefDef<Alias extends string = string> = {
  readonly _kind: 'SecretRef';
  readonly alias: Alias;
  readonly description?: string;
  readonly required: boolean;
  readonly scope: SecretScope;
  readonly resourceName?: string;
  readonly toIR: () => CompiledSecretRefIR;
};

const FORBIDDEN_PLAINTEXT_SECRET_KEYS = [
  'value',
  'secret',
  'secretValue',
  'plaintext',
  'token',
  'apiKey',
  'password',
] as const;

function assertNoPlaintextSecretFields(alias: string, opts: unknown): void {
  if (!opts || typeof opts !== 'object') return;
  for (const key of FORBIDDEN_PLAINTEXT_SECRET_KEYS) {
    if (key in opts && Object.getOwnPropertyDescriptor(opts, key)?.value !== undefined) {
      throw new DomainCompileError([
        {
          code: 'PLAINTEXT_SECRET_FORBIDDEN',
          path: `Secret.ref('${alias}').${key}`,
          message: `Secret.ref('${alias}') forbids plaintext secret field '${key}'. Declare only alias metadata and manage secret values out-of-band via Teable credentials.`,
        },
      ]);
    }
  }
}

export const Secret = {
  ref<Alias extends string>(alias: Alias, opts?: SecretRefOptions): SecretRefDef<Alias> {
    if (!SECRET_ALIAS_PATTERN.test(alias)) {
      throw new DomainCompileError([
        {
          code: 'INVALID_SECRET_ALIAS',
          path: `Secret.ref('${alias}')`,
          message: `Invalid Secret.ref alias '${alias}'. Must match ${SECRET_ALIAS_PATTERN.source} (e.g. STRIPE_API_KEY).`,
        },
      ]);
    }
    assertNoPlaintextSecretFields(alias, opts);
    const required = opts?.required ?? true;
    const scope: SecretScope = opts?.scope ?? 'user';
    const toIR = (): CompiledSecretRefIR => ({
      alias,
      ...(opts?.description !== undefined ? { description: opts.description } : {}),
      required,
      scope,
      ...(opts?.resourceName !== undefined ? { resourceName: opts.resourceName } : {}),
    });
    return {
      _kind: 'SecretRef',
      alias,
      ...(opts?.description !== undefined ? { description: opts.description } : {}),
      required,
      scope,
      ...(opts?.resourceName !== undefined ? { resourceName: opts.resourceName } : {}),
      toIR,
    };
  },
};

export type IntegrationProviderSource = 'composio' | 'native' | 'any';

export type IntegrationUseOptions = {
  readonly actions?: ReadonlyArray<string>;
  readonly events?: ReadonlyArray<string>;
  readonly required?: boolean;
  readonly alias?: string;
  readonly description?: string;
  readonly source?: IntegrationProviderSource;
};

export type CompiledIntegrationUseIR = {
  readonly toolkit: string;
  readonly alias: string;
  readonly actions: ReadonlyArray<string>;
  readonly events: ReadonlyArray<string>;
  readonly required: boolean;
  readonly source: IntegrationProviderSource;
  readonly description?: string;
};

export type IntegrationUseDef<Toolkit extends string = string> = {
  readonly _kind: 'IntegrationUse';
  readonly toolkit: Toolkit;
  readonly alias: string;
  readonly actions: ReadonlyArray<string>;
  readonly events: ReadonlyArray<string>;
  readonly required: boolean;
  readonly source: IntegrationProviderSource;
  readonly description?: string;
  readonly toIR: () => CompiledIntegrationUseIR;
};

function defaultIntegrationAlias(toolkit: string): string {
  const alias = toolkit
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/\W/g, '_')
    .toUpperCase();
  return /^[A-Z]/.test(alias) ? alias : `C_${alias}`;
}

export const Integration = {
  use<Toolkit extends string>(
    toolkit: Toolkit,
    opts?: IntegrationUseOptions
  ): IntegrationUseDef<string> {
    const trimmed = toolkit.trim();
    if (!trimmed) {
      throw new DomainCompileError([
        {
          code: 'INVALID_INTEGRATION_TOOLKIT',
          path: 'Integration.use',
          message: 'Integration.use requires a non-empty toolkit slug',
        },
      ]);
    }
    assertNoPlaintextSecretFields(trimmed, opts);
    const alias = opts?.alias ?? defaultIntegrationAlias(trimmed);
    if (!SECRET_ALIAS_PATTERN.test(alias)) {
      throw new DomainCompileError([
        {
          code: 'INVALID_INTEGRATION_ALIAS',
          path: `Integration.use('${trimmed}')`,
          message: `Invalid Integration.use alias '${alias}' for toolkit '${trimmed}'. Must match ${SECRET_ALIAS_PATTERN.source}.`,
        },
      ]);
    }
    const actions = opts?.actions ? [...opts.actions] : [];
    const events = opts?.events ? [...opts.events] : [];
    const required = opts?.required ?? true;
    const source: IntegrationProviderSource = opts?.source ?? 'any';

    const toIR = (): CompiledIntegrationUseIR => ({
      toolkit: trimmed,
      alias,
      actions,
      events,
      required,
      source,
      ...(opts?.description !== undefined ? { description: opts.description } : {}),
    });

    return {
      _kind: 'IntegrationUse',
      toolkit: trimmed,
      alias,
      actions,
      events,
      required,
      source,
      ...(opts?.description !== undefined ? { description: opts.description } : {}),
      toIR,
    };
  },
};

// ---------------------------------------------------------------------------
// Platform Assets IR Bundle & Helper
// ---------------------------------------------------------------------------

export type CompiledPlatformAssetsIR = {
  readonly queryLibraries?: ReadonlyArray<CompiledQueryLibraryIR>;
  readonly folders?: ReadonlyArray<CompiledFolderIR>;
  readonly dashboards?: ReadonlyArray<CompiledDashboardIR>;
  readonly secrets?: ReadonlyArray<CompiledSecretRefIR>;
  readonly integrations?: ReadonlyArray<CompiledIntegrationUseIR>;
};

export type PlatformAssetsSpec = {
  readonly queryLibraries?: ReadonlyArray<QueryLibraryDef | CompiledQueryLibraryIR>;
  readonly folders?: ReadonlyArray<FolderDef | CompiledFolderIR>;
  readonly dashboards?: ReadonlyArray<DashboardDef | CompiledDashboardIR>;
  readonly secrets?: ReadonlyArray<SecretRefDef | CompiledSecretRefIR>;
  readonly integrations?: ReadonlyArray<IntegrationUseDef | CompiledIntegrationUseIR>;
};

export function compilePlatformAssetsIR(input: PlatformAssetsSpec): CompiledPlatformAssetsIR {
  return {
    ...(input.queryLibraries
      ? {
          queryLibraries: input.queryLibraries.map((item) =>
            '_kind' in item ? item.toIR() : item
          ),
        }
      : {}),
    ...(input.folders
      ? {
          folders: input.folders.map((item) => ('_kind' in item ? item.toIR() : item)),
        }
      : {}),
    ...(input.dashboards
      ? {
          dashboards: input.dashboards.map((item) => ('_kind' in item ? item.toIR() : item)),
        }
      : {}),
    ...(input.secrets
      ? {
          secrets: input.secrets.map((item) => ('_kind' in item ? item.toIR() : item)),
        }
      : {}),
    ...(input.integrations
      ? {
          integrations: input.integrations.map((item) => ('_kind' in item ? item.toIR() : item)),
        }
      : {}),
  };
}
