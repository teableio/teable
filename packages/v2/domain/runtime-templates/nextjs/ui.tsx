import * as ReactRuntime from 'react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

function resolveUseDeferredValue(): <T>(value: T) => T {
  const candidate = Reflect.get(ReactRuntime, 'useDeferredValue');
  if (typeof candidate === 'function') {
    return <T,>(value: T): T => Reflect.apply(candidate, undefined, [value]);
  }
  return <T,>(value: T): T => value;
}

const useDeferredValue = resolveUseDeferredValue();

function isRec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toRecordArray(value: unknown): ReadonlyArray<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter(isRec) : [];
}

function toStringArray(value: unknown): ReadonlyArray<string> {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

function copyObjectToRecord(obj: unknown): Record<string, unknown> {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = v;
  }
  return out;
}

function readObjProp(obj: unknown, key: string): unknown {
  if (typeof obj !== 'object' || obj === null) return undefined;
  return Reflect.get(obj, key);
}

function isRecordKey<K extends string>(map: Readonly<Record<K, unknown>>, key: string): key is K {
  return Object.prototype.hasOwnProperty.call(map, key);
}

function toStringKeyRecord<K extends string, V>(
  src: Readonly<Record<K, V>> | undefined
): Readonly<Record<string, V>> {
  const out: Record<string, V> = {};
  if (!src) return out;
  for (const key of Object.keys(src)) {
    if (isRecordKey(src, key)) {
      out[key] = src[key];
    }
  }
  return out;
}

export type DomainFieldMetaLike = {
  readonly name?: string;
  readonly label?: string;
  readonly displayName?: string;
  readonly type?: string;
  readonly optional?: boolean;
  readonly notNull?: boolean;
  readonly isComputed?: boolean;
  readonly inferredValueType?: string;
  readonly ratingMax?: number;
  readonly choices?: ReadonlyArray<string>;
  readonly relationTarget?: string;
  readonly linkTarget?: string;
  readonly relationship?: string;
};

export type DomainViewMetaLike = {
  readonly name: string;
  readonly type: string;
  readonly groupBy?: string;
  readonly stackField?: string;
};

export type DomainEntityMetaLike = {
  readonly name: string;
  readonly displayName: string;
  readonly primaryField: string;
  readonly views: ReadonlyArray<DomainViewMetaLike>;
  readonly fields: Readonly<Record<string, DomainFieldMetaLike>>;
};

export type DomainCommandFieldMetaLike = {
  readonly name: string;
  readonly label: string;
  readonly type: string;
  readonly optional: boolean;
  readonly choices?: ReadonlyArray<string>;
  readonly relationTarget?: string;
  readonly linkTarget?: string;
  readonly relationship?: string;
  readonly ratingMax?: number;
};

export type DomainCommandMetaLike = {
  readonly name: string;
  readonly kind: string;
  readonly targetEntity: string;
  readonly fields: ReadonlyArray<DomainCommandFieldMetaLike>;
};

export type DomainQueryMetaLike = {
  readonly name: string;
  readonly kind: string;
  readonly fromEntity: string;
  readonly inSnapshot: boolean;
  readonly hasWhere: boolean;
};

export type DomainPageQueryMetaLike = {
  readonly alias: string;
  readonly queryName: string;
};

export type DomainPageActionMetaLike = {
  readonly alias: string;
  readonly commandName: string;
};

export type DomainPageMetaLike = {
  readonly name: string;
  readonly route: string;
  readonly title?: string;
  readonly subtitle?: string;
  readonly defaultView?: 'auto' | 'table' | 'kanban' | string;
  readonly primaryEntity?: string;
  readonly requiresAuth?: boolean;
  readonly queries?: ReadonlyArray<DomainPageQueryMetaLike>;
  readonly actions?: ReadonlyArray<DomainPageActionMetaLike>;
};

export type DomainOptionItem = {
  readonly value: string;
  readonly label: string;
};

export type DomainAppSnapshotData = Readonly<
  Record<string, ReadonlyArray<Record<string, unknown>>>
>;

export type DomainAppSnapshotState<TSnapshot = DomainAppSnapshotData> = {
  readonly data: TSnapshot;
  readonly isFetching: boolean;
  readonly refetchAll: () => Promise<void>;
};

export type DomainFieldValueProps<TEntity extends string = string> = {
  readonly entity: TEntity;
  readonly field: string;
  readonly value?: unknown;
  readonly row?: object;
};

export type DomainMetricCardProps = {
  readonly label: string;
  readonly value: string | number | null | undefined;
  readonly sublabel?: string;
  readonly hint?: string;
  readonly className?: string;
};

export type DomainWorkspaceTab<TTab extends string = string> = {
  readonly id: TTab;
  readonly label: string;
  readonly badge?: string | number;
  readonly href?: string;
  readonly requiresAuth?: boolean;
};

export type DomainUiLinkProps = {
  readonly href: string;
  readonly className?: string;
  readonly onClick?: () => void;
  readonly children?: ReactNode;
};

export type DomainUiNavigationAdapter = {
  readonly Link?: (props: DomainUiLinkProps) => ReactNode;
  readonly usePathname?: () => string | undefined;
  readonly useRefresh?: () => (() => void) | undefined;
  readonly useLinkPending?: (href: string) => boolean;
};

export type DomainEntityTablePaginationProps = {
  readonly page: number;
  readonly pageSize: number;
  readonly totalCount?: number;
  readonly hasNextPage?: boolean;
  readonly onPageChange: (nextPage: number) => void;
};

export type DomainWorkspaceShellProps<TTab extends string = string> = {
  readonly title: string;
  readonly subtitle?: string;
  readonly tabs: ReadonlyArray<DomainWorkspaceTab<TTab>>;
  readonly activeTab?: TTab;
  readonly activeHref?: string;
  readonly onTabChange?: (tab: NoInfer<TTab>) => void;
  readonly actions?: ReactNode;
  readonly hideHeader?: boolean;
  readonly hideTabs?: boolean;
  readonly children: ReactNode;
};

export type DomainWorkspacePageProps<TPage extends string = string> = {
  readonly page: TPage | (string & NonNullable<unknown>);
  readonly initialData: object;
  readonly title?: string;
  readonly subtitle?: string;
  readonly defaultView?: 'auto' | 'table' | 'kanban';
  readonly headerActions?: ReactNode;
  readonly accessError?: string;
  readonly hideShell?: boolean;
  readonly hideHeader?: boolean;
  readonly hideTabs?: boolean;
  readonly children?: ReactNode;
};

export type DomainEntityTableProps<
  TEntity extends string = string,
  TRow extends object = Record<string, unknown>,
> = {
  readonly entity: TEntity;
  readonly rows: ReadonlyArray<TRow>;
  readonly columns?: ReadonlyArray<string>;
  readonly title?: string;
  readonly searchPlaceholder?: string;
  readonly searchValue?: string;
  readonly onSearchChange?: (value: string) => void;
  readonly filterField?: string;
  readonly onRowClick?: (row: TRow) => void;
  readonly renderRowActions?: (row: TRow) => ReactNode;
  readonly headerActions?: ReactNode;
  readonly pagination?: DomainEntityTablePaginationProps;
  readonly emptyText?: string;
};

export type DomainKanbanProps<
  TEntity extends string = string,
  TRow extends object = Record<string, unknown>,
> = {
  readonly entity: TEntity;
  readonly rows: ReadonlyArray<TRow>;
  readonly stackField?: string;
  readonly titleField?: string;
  readonly subtitleFields?: ReadonlyArray<string>;
  readonly valueField?: string;
  readonly onMove?: (row: TRow, nextStage: string) => void | Promise<unknown>;
  readonly onCardClick?: (row: TRow) => void;
};

export type DomainCommandFormProps<TCommand extends string = string> = {
  readonly command: TCommand | (string & NonNullable<unknown>);
  readonly defaultValues?: object;
  readonly hiddenFields?: ReadonlyArray<string>;
  readonly submitLabel?: string;
  readonly relationOptions?: Readonly<Record<string, ReadonlyArray<DomainOptionItem>>>;
  readonly onSuccess?: (data: unknown) => void;
  readonly onCancel?: () => void;
};

export type DomainCommandDialogProps<TCommand extends string = string> = {
  readonly command: TCommand | (string & NonNullable<unknown>);
  readonly triggerLabel?: string;
  readonly title?: string;
  readonly defaultValues?: object;
  readonly hiddenFields?: ReadonlyArray<string>;
  readonly submitLabel?: string;
  readonly relationOptions?: Readonly<Record<string, ReadonlyArray<DomainOptionItem>>>;
  readonly onSuccess?: (data: unknown) => void;
};

export type DomainUiCommandHookResult = {
  readonly isPending: boolean;
  readonly error: { readonly _tag: string; readonly message: string } | null;
  execute(input: Readonly<Record<string, unknown>>): Promise<unknown>;
};

export type CreateDomainUiConfig<
  TEntityName extends string = string,
  TCommandName extends string = string,
  TSnapshot = DomainAppSnapshotData,
  TPageName extends string = string,
> = {
  readonly meta: Readonly<Record<TEntityName, DomainEntityMetaLike>>;
  readonly commandMeta: Readonly<Record<TCommandName, DomainCommandMetaLike>>;
  readonly queryMeta: Readonly<Record<string, DomainQueryMetaLike>>;
  readonly pageMeta?: Readonly<Record<TPageName, DomainPageMetaLike>>;
  readonly QueryProvider?: (props: { readonly children: ReactNode }) => ReactNode;
  readonly useSnapshot?: (initialSnapshot: TSnapshot) => DomainAppSnapshotState<TSnapshot>;
  readonly useCommand?: (
    command: TCommandName,
    options?: { readonly onSuccess?: (data: unknown) => void }
  ) => DomainUiCommandHookResult;
  readonly navigation?: DomainUiNavigationAdapter;
  readonly useInvalidateCommand?: () => (commandName?: string, pageName?: string) => void;
};

export type DomainUiKit<
  TEntityName extends string = string,
  TCommandName extends string = string,
  TSnapshot = DomainAppSnapshotData,
  THasSnapshot extends boolean = boolean,
  TPageName extends string = string,
> = {
  readonly DomainAppProvider: (props: {
    readonly initialSnapshot?: THasSnapshot extends true ? TSnapshot : TSnapshot;
    readonly children: ReactNode;
  }) => ReactNode;
  readonly useDomainAppSnapshot: () => DomainAppSnapshotState<TSnapshot>;
  readonly DomainFieldValue: (props: DomainFieldValueProps<TEntityName>) => ReactNode;
  readonly DomainMetricCard: (props: DomainMetricCardProps) => ReactNode;
  readonly DomainWorkspaceShell: <TTab extends string = string>(
    props: DomainWorkspaceShellProps<TTab>
  ) => ReactNode;
  readonly DomainWorkspacePage: (props: DomainWorkspacePageProps<TPageName>) => ReactNode;
  readonly DomainEntityTable: <
    TEntity extends TEntityName = TEntityName,
    TRow extends object = Record<string, unknown>,
  >(
    props: DomainEntityTableProps<TEntity, TRow>
  ) => ReactNode;
  readonly DomainKanban: <
    TEntity extends TEntityName = TEntityName,
    TRow extends object = Record<string, unknown>,
  >(
    props: DomainKanbanProps<TEntity, TRow>
  ) => ReactNode;
  readonly DomainCommandForm: <TCommand extends TCommandName = TCommandName>(
    props: DomainCommandFormProps<TCommand>
  ) => ReactNode;
  readonly DomainCommandDialog: <TCommand extends TCommandName = TCommandName>(
    props: DomainCommandDialogProps<TCommand>
  ) => ReactNode;
};

const PILL_PALETTE = [
  'bg-slate-100 text-slate-700 border-slate-200',
  'bg-blue-50 text-blue-700 border-blue-200',
  'bg-emerald-50 text-emerald-700 border-emerald-200',
  'bg-amber-50 text-amber-800 border-amber-200',
  'bg-rose-50 text-rose-700 border-rose-200',
  'bg-violet-50 text-violet-700 border-violet-200',
] as const;

const COMPUTED_TYPES = new Set(['formula', 'rollup', 'lookup']);

function getPillClass(value: string, choices?: ReadonlyArray<string>): string {
  if (choices && choices.length > 0) {
    const idx = choices.indexOf(value);
    if (idx >= 0) return PILL_PALETTE[idx % PILL_PALETTE.length]!;
  }
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return PILL_PALETTE[hash % PILL_PALETTE.length]!;
}

function findSnapshotQueryForEntity(
  queryMetaMap: Readonly<Record<string, DomainQueryMetaLike>>,
  targetEntity: string
): DomainQueryMetaLike | undefined {
  const candidates = Object.values(queryMetaMap).filter(
    (q) => q.fromEntity === targetEntity && q.inSnapshot && q.kind === 'records'
  );
  return candidates.find((q) => !q.hasWhere) ?? candidates[0];
}

function resolveEntitySnapshotRows(
  queryMetaMap: Readonly<Record<string, DomainQueryMetaLike>>,
  snapshotData: unknown,
  targetEntity: string
): ReadonlyArray<Record<string, unknown>> {
  if (!snapshotData || typeof snapshotData !== 'object') return [];
  const queryMeta = findSnapshotQueryForEntity(queryMetaMap, targetEntity);
  if (!queryMeta) return [];
  return toRecordArray(readObjProp(snapshotData, queryMeta.name));
}

function resolveSnapshotLinkOptions(
  metaMap: Readonly<Record<string, DomainEntityMetaLike>>,
  queryMetaMap: Readonly<Record<string, DomainQueryMetaLike>>,
  snapshotData: unknown,
  targetEntity: string
): ReadonlyArray<DomainOptionItem> {
  const rows = resolveEntitySnapshotRows(queryMetaMap, snapshotData, targetEntity);
  const primaryField = metaMap[targetEntity]?.primaryField ?? 'name';
  const items: DomainOptionItem[] = [];
  for (const row of rows) {
    const rawId = row.id;
    if (rawId === undefined || rawId === null || rawId === '') continue;
    const value = String(rawId);
    const labelRaw = row[primaryField] ?? row.name ?? row.title ?? value;
    items.push({ value, label: String(labelRaw) });
  }
  return items;
}

function extractLinkItemKey(item: unknown): string {
  const idVal = readObjProp(item, 'id');
  if (idVal !== undefined) {
    return String(idVal);
  }
  return String(item);
}

function resolveSnapshotLinkDisplay(
  metaMap: Readonly<Record<string, DomainEntityMetaLike>>,
  queryMetaMap: Readonly<Record<string, DomainQueryMetaLike>>,
  snapshotData: unknown,
  targetEntity: string,
  rawValue: unknown
): unknown {
  const options = resolveSnapshotLinkOptions(metaMap, queryMetaMap, snapshotData, targetEntity);
  if (options.length === 0) return rawValue;
  const map = new Map(options.map((opt) => [opt.value, opt.label] as const));
  if (Array.isArray(rawValue)) {
    return rawValue.map((item) => {
      const key = extractLinkItemKey(item);
      if (map.has(key)) return map.get(key)!;
      const titleVal = readObjProp(item, 'title');
      if (titleVal !== undefined) {
        return String(titleVal);
      }
      return key;
    });
  }
  const key = extractLinkItemKey(rawValue);
  return map.get(key) ?? rawValue;
}

function extractObjectDisplay(item: unknown): string {
  if (item && typeof item === 'object') {
    const titleVal = readObjProp(item, 'title');
    if (titleVal !== undefined && titleVal !== null) return String(titleVal);
    const nameVal = readObjProp(item, 'name');
    if (nameVal !== undefined && nameVal !== null) return String(nameVal);
    const idVal = readObjProp(item, 'id');
    if (idVal !== undefined && idVal !== null) return String(idVal);
  }
  return String(item);
}

function formatDateValue(value: unknown): string {
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return String(value);
}

function formatNumberValue(num: number, currency?: string): string {
  if (currency) {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(num);
  }
  return Number.isInteger(num)
    ? num.toLocaleString()
    : num.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function formatRatingValue(value: unknown, ratingMax?: number): string | undefined {
  const num = Number(value);
  if (!Number.isFinite(num)) return undefined;
  const max = ratingMax ?? 5;
  const filled = Math.max(0, Math.min(max, Math.round(num)));
  return '★'.repeat(filled) + '☆'.repeat(Math.max(0, max - filled));
}

function formatFallbackValue(value: unknown): string {
  if (Array.isArray(value)) {
    const items = value.map(extractObjectDisplay).filter((s) => s.length > 0);
    return items.length > 0 ? items.join(', ') : '—';
  }
  return typeof value === 'object' ? extractObjectDisplay(value) : String(value);
}

function resolveValueKind(fieldMeta?: DomainFieldMetaLike): string | undefined {
  const kind = fieldMeta?.type;
  if (!kind || !COMPUTED_TYPES.has(kind)) return kind;
  return fieldMeta?.inferredValueType ?? kind;
}

export function formatDomainValue(
  value: unknown,
  fieldMeta?: DomainFieldMetaLike,
  options?: { readonly currency?: string }
): string {
  const effectiveKind = resolveValueKind(fieldMeta);
  if (effectiveKind === 'checkbox' || effectiveKind === 'boolean') {
    return value ? '✓' : '—';
  }
  if (value === null || value === undefined || value === '') {
    return '—';
  }
  if (effectiveKind === 'date') {
    return formatDateValue(value);
  }
  if (effectiveKind === 'rating') {
    const stars = formatRatingValue(value, fieldMeta?.ratingMax);
    if (stars !== undefined) return stars;
  }
  if (effectiveKind === 'number') {
    const num = typeof value === 'number' ? value : Number(value);
    if (Number.isFinite(num)) return formatNumberValue(num, options?.currency);
  }
  return formatFallbackValue(value);
}

function isMultiLinkField(field: DomainCommandFieldMetaLike): boolean {
  return (
    field.type === 'link' && (field.relationship === 'manyMany' || field.relationship === 'oneMany')
  );
}

function buildInitialCommandValues(
  cmdMeta: DomainCommandMetaLike | undefined,
  defaultValues?: object
): Record<string, unknown> {
  const out: Record<string, unknown> = copyObjectToRecord(defaultValues);
  for (const field of cmdMeta?.fields ?? []) {
    if (out[field.name] !== undefined) continue;
    if (field.type === 'checkbox') {
      out[field.name] = false;
    } else if (field.type === 'multipleSelect' || isMultiLinkField(field)) {
      out[field.name] = [];
    } else if (
      !field.optional &&
      field.type === 'singleSelect' &&
      field.choices &&
      field.choices.length > 0
    ) {
      out[field.name] = field.choices[0];
    } else {
      out[field.name] = '';
    }
  }
  return out;
}

function parseMultiStringArray(raw: unknown): ReadonlyArray<string> {
  if (Array.isArray(raw)) {
    return raw.map(String).filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function assignNumberPayloadValue(
  payload: Record<string, unknown>,
  field: DomainCommandFieldMetaLike,
  raw: unknown
): void {
  if (raw === '' || raw === undefined || raw === null) {
    if (!field.optional) payload[field.name] = 0;
    return;
  }
  const parsed = Number(raw);
  if (Number.isFinite(parsed)) payload[field.name] = parsed;
}

function assignFieldPayloadValue(
  payload: Record<string, unknown>,
  field: DomainCommandFieldMetaLike,
  raw: unknown
): void {
  if (field.type === 'checkbox') {
    if (raw !== undefined) payload[field.name] = Boolean(raw);
    return;
  }
  if (field.type === 'number' || field.type === 'rating') {
    assignNumberPayloadValue(payload, field, raw);
    return;
  }
  if (field.type === 'multipleSelect' || isMultiLinkField(field)) {
    const arr = parseMultiStringArray(raw);
    if (arr.length > 0 || !field.optional) payload[field.name] = arr;
    return;
  }
  if (raw !== undefined && raw !== null && raw !== '') {
    payload[field.name] = raw;
  } else if (!field.optional) {
    payload[field.name] = '';
  }
}

function buildCommandPayload(
  cmdMeta: DomainCommandMetaLike,
  values: Readonly<Record<string, unknown>>,
  defaultValues?: object
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(copyObjectToRecord(defaultValues))) {
    if (v !== undefined) payload[k] = v;
  }
  for (const field of cmdMeta.fields) {
    assignFieldPayloadValue(payload, field, values[field.name]);
  }
  return payload;
}

function hasExplicitLabel(val: unknown): boolean {
  return val !== undefined && val !== null && val !== '' && (!Array.isArray(val) || val.length > 0);
}

function renderLinkBadgeValue(resolved: unknown): ReactNode {
  if (resolved === null || resolved === undefined || resolved === '') {
    return <span className="text-slate-400">—</span>;
  }
  if (Array.isArray(resolved)) {
    if (resolved.length === 0) return <span className="text-slate-400">—</span>;
    return (
      <span className="inline-flex flex-wrap gap-1">
        {resolved.map((item, idx) => {
          const labelText = extractObjectDisplay(item);
          return (
            <span
              key={`${labelText}-${idx}`}
              className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700"
            >
              {labelText}
            </span>
          );
        })}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700">
      {extractObjectDisplay(resolved)}
    </span>
  );
}

function renderSelectBadges(
  rawValue: unknown,
  kind: string,
  choices?: ReadonlyArray<string>
): ReactNode {
  if (kind === 'singleSelect') {
    if (rawValue === null || rawValue === undefined || rawValue === '') {
      return <span className="text-slate-400">—</span>;
    }
    const text = String(rawValue);
    return (
      <span
        className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${getPillClass(text, choices)}`}
      >
        {text}
      </span>
    );
  }
  const items = Array.isArray(rawValue) ? rawValue.map(String).filter(Boolean) : [];
  if (items.length === 0) return <span className="text-slate-400">—</span>;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {items.map((item, idx) => (
        <span
          key={`${item}-${idx}`}
          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${getPillClass(item, choices)}`}
        >
          {item}
        </span>
      ))}
    </span>
  );
}

type FieldControlProps = {
  readonly inputId: string;
  readonly field: DomainCommandFieldMetaLike;
  readonly val: unknown;
  readonly linkOpts: ReadonlyArray<DomainOptionItem>;
  readonly setField: (name: string, nextValue: unknown) => void;
  readonly toggleArrayValue: (name: string, item: string) => void;
};

const INPUT_CLASS =
  'rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 focus:border-slate-400 focus:outline-none';

function renderSingleSelectControl({
  inputId,
  field,
  val,
  setField,
}: FieldControlProps): ReactNode {
  return (
    <select
      id={inputId}
      value={typeof val === 'string' ? val : String(val ?? '')}
      required={!field.optional}
      onChange={(e) => setField(field.name, e.target.value)}
      className={INPUT_CLASS}
    >
      {field.optional ? <option value="">Select {field.label}...</option> : null}
      {(field.choices ?? []).map((choice) => (
        <option key={choice} value={choice}>
          {choice}
        </option>
      ))}
    </select>
  );
}

function renderMultiSelectControl({ field, val, toggleArrayValue }: FieldControlProps): ReactNode {
  return (
    <div className="flex flex-wrap gap-1.5">
      {(field.choices ?? []).map((choice) => {
        const selected = toStringArray(val).includes(choice);
        return (
          <button
            key={choice}
            type="button"
            onClick={() => toggleArrayValue(field.name, choice)}
            className={`rounded-full border px-2.5 py-1 text-xs font-medium transition-colors ${
              selected
                ? 'border-slate-900 bg-slate-900 text-white'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {choice}
          </button>
        );
      })}
    </div>
  );
}

function renderMultiLinkControl({
  inputId,
  field,
  val,
  linkOpts,
  setField,
  toggleArrayValue,
}: FieldControlProps): ReactNode {
  const targetEntity = field.relationTarget ?? field.linkTarget;
  if (linkOpts.length === 0) {
    return (
      <input
        id={inputId}
        type="text"
        value={Array.isArray(val) ? toStringArray(val).join(', ') : String(val ?? '')}
        placeholder={targetEntity ? `${targetEntity} IDs (comma-separated)` : field.label}
        onChange={(e) => setField(field.name, e.target.value)}
        className={INPUT_CLASS}
      />
    );
  }
  return (
    <div className="flex flex-wrap gap-1.5">
      {linkOpts.map((opt) => {
        const selected = toStringArray(val).includes(opt.value);
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => toggleArrayValue(field.name, opt.value)}
            className={`rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
              selected
                ? 'border-slate-900 bg-slate-900 text-white'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

function toStringValue(val: unknown): string {
  return typeof val === 'string' ? val : String(val ?? '');
}

function renderScalarInputControl({ inputId, field, val, setField }: FieldControlProps): ReactNode {
  const targetEntity = field.relationTarget ?? field.linkTarget;
  if (field.type === 'longText') {
    return (
      <textarea
        id={inputId}
        rows={3}
        value={toStringValue(val)}
        required={!field.optional}
        onChange={(e) => setField(field.name, e.target.value)}
        className={INPUT_CLASS}
      />
    );
  }
  if (field.type === 'number' || field.type === 'rating') {
    return (
      <input
        id={inputId}
        type="number"
        step="any"
        value={val === undefined || val === null ? '' : String(val)}
        required={!field.optional}
        onChange={(e) => setField(field.name, e.target.value)}
        className={INPUT_CLASS}
      />
    );
  }
  if (field.type === 'date') {
    return (
      <input
        id={inputId}
        type="date"
        value={toStringValue(val).slice(0, 10)}
        required={!field.optional}
        onChange={(e) => setField(field.name, e.target.value)}
        className={INPUT_CLASS}
      />
    );
  }
  return (
    <input
      id={inputId}
      type="text"
      value={toStringValue(val)}
      required={!field.optional}
      placeholder={targetEntity ? `${targetEntity} ID` : undefined}
      onChange={(e) => setField(field.name, e.target.value)}
      className={INPUT_CLASS}
    />
  );
}

function renderCommandFieldControl(params: {
  readonly command: string;
  readonly field: DomainCommandFieldMetaLike;
  readonly val: unknown;
  readonly linkOpts: ReadonlyArray<DomainOptionItem>;
  readonly hasSnapshotSource: boolean;
  readonly setField: (name: string, nextValue: unknown) => void;
  readonly toggleArrayValue: (name: string, item: string) => void;
}): ReactNode {
  const { command, field, val, linkOpts, hasSnapshotSource, setField, toggleArrayValue } = params;
  const ctrl: FieldControlProps = {
    inputId: `cmd-${command}-${field.name}`,
    field,
    val,
    linkOpts,
    setField,
    toggleArrayValue,
  };
  if (field.type === 'singleSelect') return renderSingleSelectControl(ctrl);
  if (field.type === 'multipleSelect') return renderMultiSelectControl(ctrl);
  if (isMultiLinkField(field)) return renderMultiLinkControl(ctrl);
  if (field.type === 'link' && hasSnapshotSource) {
    return (
      <select
        id={ctrl.inputId}
        value={typeof val === 'string' ? val : String(val ?? '')}
        required={!field.optional}
        onChange={(e) => setField(field.name, e.target.value)}
        className={INPUT_CLASS}
      >
        <option value="">Select {field.label}...</option>
        {linkOpts.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    );
  }
  return renderScalarInputControl(ctrl);
}

const EMPTY_REFETCH = (): Promise<void> => Promise.resolve();
const EMPTY_SNAPSHOT: Record<string, never> = {};

function useNoopCommand(): DomainUiCommandHookResult {
  return {
    isPending: false,
    error: null,
    execute: async () => ({ ok: false as const }),
  };
}

function DomainMetricCard({ label, value, sublabel, hint, className }: DomainMetricCardProps) {
  const caption = sublabel ?? hint;
  const formattedValue =
    value === null || value === undefined
      ? '—'
      : typeof value === 'number'
        ? value.toLocaleString()
        : String(value);
  return (
    <div className={`rounded-xl border border-slate-200 bg-white p-4 shadow-xs ${className ?? ''}`}>
      <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">{label}</p>
      <p className="mt-1.5 text-2xl font-semibold tabular-nums text-slate-900">{formattedValue}</p>
      {caption ? <p className="mt-1 text-xs text-slate-500">{caption}</p> : null}
    </div>
  );
}

function resolveTableColumns(
  columns: ReadonlyArray<string> | undefined,
  entityMeta: DomainEntityMetaLike | undefined,
  rows: ReadonlyArray<object>
): ReadonlyArray<string> {
  if (columns && columns.length > 0) return columns;
  const fieldKeys = entityMeta ? Object.keys(entityMeta.fields) : [];
  if (rows.length === 0) return fieldKeys;
  const sample = copyObjectToRecord(rows[0]);
  const presentMetaCols = fieldKeys.filter((k) => k in sample);
  const linkLabelSet = new Set(
    fieldKeys.filter((k) => entityMeta?.fields[k]?.type === 'link').map((k) => `${k}Label`)
  );
  const extraCols = Object.keys(sample).filter(
    (k) => k !== 'id' && !fieldKeys.includes(k) && !linkLabelSet.has(k)
  );
  const combined = [...presentMetaCols, ...extraCols];
  return combined.length > 0 ? combined : fieldKeys;
}

function resolveAutoFilterField(
  filterField: string | undefined,
  entityMeta: DomainEntityMetaLike | undefined,
  resolvedColumns: ReadonlyArray<string>
): string | undefined {
  if (filterField) return filterField;
  for (const col of resolvedColumns) {
    const fm = entityMeta?.fields[col];
    if (fm?.type === 'singleSelect' && fm.choices && fm.choices.length > 0) return col;
  }
  return undefined;
}

type WorkspaceQueryDataset = {
  readonly alias: string;
  readonly queryName: string;
  readonly kind: string;
  readonly entityName: string;
  readonly rows: ReadonlyArray<Record<string, unknown>>;
};

function buildWorkspaceTabs(
  pageMeta: Readonly<Record<string, DomainPageMetaLike>> | undefined
): ReadonlyArray<DomainWorkspaceTab> {
  if (!pageMeta) return [];
  return Object.values(pageMeta)
    .filter((p) => !p.route.includes(':'))
    .map((p) => ({
      id: p.name,
      label: p.title ?? p.name,
      href: p.route,
      ...(p.requiresAuth ? { requiresAuth: true } : {}),
    }));
}

function collectPageDatasets(
  currentMeta: DomainPageMetaLike | undefined,
  queryMeta: Readonly<Record<string, DomainQueryMetaLike>>,
  dataRecord: Readonly<Record<string, unknown>>
): ReadonlyArray<WorkspaceQueryDataset> {
  const entries = currentMeta?.queries
    ? currentMeta.queries.map((pq) => [pq.alias, pq.queryName] as const)
    : Object.keys(dataRecord).map((alias) => [alias, alias] as const);
  const out: WorkspaceQueryDataset[] = [];
  for (const [alias, queryName] of entries) {
    const qm = queryMeta[queryName];
    const raw = dataRecord[alias];
    if (!qm || !Array.isArray(raw)) continue;
    out.push({
      alias,
      queryName,
      kind: qm.kind,
      entityName: qm.fromEntity,
      rows: toRecordArray(raw),
    });
  }
  return out;
}

function orderRecordDatasets(
  datasets: ReadonlyArray<WorkspaceQueryDataset>,
  primaryEntity: string | undefined
): ReadonlyArray<WorkspaceQueryDataset> {
  const records = datasets.filter((d) => d.kind === 'records');
  if (!primaryEntity) return records;
  const primary = records.filter((d) => d.entityName === primaryEntity);
  const rest = records.filter((d) => d.entityName !== primaryEntity);
  return [...primary, ...rest];
}

function appendOptionItem(
  buckets: Map<string, Map<string, string>>,
  entityName: string,
  value: unknown,
  labelRaw: unknown
): void {
  if (value === undefined || value === null || value === '') return;
  const id = String(value);
  let entityMap = buckets.get(entityName);
  if (!entityMap) {
    entityMap = new Map<string, string>();
    buckets.set(entityName, entityMap);
  }
  const label =
    labelRaw !== undefined && labelRaw !== null && labelRaw !== '' ? String(labelRaw) : id;
  const prev = entityMap.get(id);
  if (prev === undefined || (prev === id && label !== id)) {
    entityMap.set(id, label);
  }
}

function harvestLinkOptionsFromRow(
  buckets: Map<string, Map<string, string>>,
  entityMeta: DomainEntityMetaLike | undefined,
  rec: Record<string, unknown>
): void {
  if (!entityMeta) return;
  for (const field of Object.values(entityMeta.fields)) {
    const target = field.relationTarget ?? field.linkTarget;
    if (field.type !== 'link' || !target || !field.name) continue;
    const rawVal = rec[field.name];
    const labelVal = rec[`${field.name}Label`];
    if (Array.isArray(rawVal)) {
      const labels = Array.isArray(labelVal) ? labelVal : [];
      rawVal.forEach((item, idx) =>
        appendOptionItem(
          buckets,
          target,
          extractLinkItemKey(item),
          labels[idx] ?? extractObjectDisplay(item)
        )
      );
    } else if (rawVal !== undefined && rawVal !== null && rawVal !== '') {
      appendOptionItem(
        buckets,
        target,
        extractLinkItemKey(rawVal),
        labelVal ?? extractObjectDisplay(rawVal)
      );
    }
  }
}

function collectOptionsFromEntityRows(
  buckets: Map<string, Map<string, string>>,
  metaMap: Readonly<Record<string, DomainEntityMetaLike>>,
  entityName: string,
  rows: ReadonlyArray<Record<string, unknown>>
): void {
  const entityMeta = metaMap[entityName];
  const primaryField = entityMeta?.primaryField ?? 'name';
  for (const rec of rows) {
    if (!rec || typeof rec !== 'object') continue;
    appendOptionItem(
      buckets,
      entityName,
      rec.id,
      rec[primaryField] ?? rec.name ?? rec.title ?? rec.id
    );
    harvestLinkOptionsFromRow(buckets, entityMeta, rec);
  }
}

function addQueryMapOptions(
  buckets: Map<string, Map<string, string>>,
  metaMap: Readonly<Record<string, DomainEntityMetaLike>>,
  queryMeta: Readonly<Record<string, DomainQueryMetaLike>>,
  sourceData: unknown
): void {
  if (!isRec(sourceData)) return;
  for (const [key, val] of Object.entries(sourceData)) {
    const qm = queryMeta[key];
    if (qm?.kind === 'records' && Array.isArray(val)) {
      collectOptionsFromEntityRows(buckets, metaMap, qm.fromEntity, toRecordArray(val));
    }
  }
}

function buildAutoRelationOptions(
  metaMap: Readonly<Record<string, DomainEntityMetaLike>>,
  queryMeta: Readonly<Record<string, DomainQueryMetaLike>>,
  dataRecord: Readonly<Record<string, unknown>>,
  appData: unknown,
  pageQueries?: ReadonlyArray<DomainPageQueryMetaLike>
): Readonly<Record<string, ReadonlyArray<DomainOptionItem>>> {
  const buckets = new Map<string, Map<string, string>>();
  for (const pq of pageQueries ?? []) {
    const qm = queryMeta[pq.queryName];
    const rows = dataRecord[pq.alias];
    if (qm?.kind === 'records' && Array.isArray(rows)) {
      collectOptionsFromEntityRows(buckets, metaMap, qm.fromEntity, toRecordArray(rows));
    }
  }
  addQueryMapOptions(buckets, metaMap, queryMeta, dataRecord);
  addQueryMapOptions(buckets, metaMap, queryMeta, appData);
  const out: Record<string, ReadonlyArray<DomainOptionItem>> = {};
  for (const [entityName, items] of buckets.entries()) {
    if (items.size > 0) {
      out[entityName] = Array.from(items.entries(), ([value, label]) => ({ value, label }));
    }
  }
  return out;
}

function formatMetricLabel(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (!spaced) return key;
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function toMetricCardValue(val: unknown): string | number | null | undefined {
  if (val === null) return null;
  if (val === undefined) return undefined;
  if (typeof val === 'string' || typeof val === 'number') return val;
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  return extractObjectDisplay(val);
}

const SKIPPED_TABLE_TYPES = new Set(['longText', 'attachment', 'button']);

function scoreColumnPriority(
  fieldKey: string,
  entityMeta: DomainEntityMetaLike | undefined
): number {
  if (fieldKey === entityMeta?.primaryField) return 0;
  const fm = entityMeta?.fields[fieldKey];
  if (!fm) return 4;
  if (fm.type === 'singleSelect') return 1;
  if (fm.type === 'link') return 2;
  if (fm.type === 'number' || fm.type === 'rating' || fm.type === 'date') return 3;
  if (SKIPPED_TABLE_TYPES.has(fm.type ?? '')) return 6;
  return 4;
}

function selectSmartTableColumns(
  entityMeta: DomainEntityMetaLike | undefined,
  rows: ReadonlyArray<Record<string, unknown>>,
  maxColumns = 7
): ReadonlyArray<string> | undefined {
  const allCols = resolveTableColumns(undefined, entityMeta, rows);
  if (allCols.length === 0) return undefined;
  if (allCols.length <= maxColumns) return allCols;
  const useful = allCols.filter((col) => {
    const fm = entityMeta?.fields[col];
    return !fm || !SKIPPED_TABLE_TYPES.has(fm.type ?? '');
  });
  const pool = useful.length > 0 ? useful : allCols;
  return [...pool]
    .sort((a, b) => scoreColumnPriority(a, entityMeta) - scoreColumnPriority(b, entityMeta))
    .slice(0, maxColumns);
}

function resolveKanbanSupport(
  entityMeta: DomainEntityMetaLike | undefined,
  preferredView: string | undefined
): { readonly supported: boolean; readonly stackField?: string } {
  const kanbanView = entityMeta?.views.find((v) => v.type === 'kanban');
  const viewField = kanbanView?.stackField ?? kanbanView?.groupBy;
  if (viewField) return { supported: true, stackField: viewField };
  const fields = entityMeta ? Object.values(entityMeta.fields) : [];
  const firstSelect = fields.find((f) => f.type === 'singleSelect')?.name;
  if (kanbanView) return { supported: Boolean(firstSelect), stackField: firstSelect };
  if (preferredView === 'kanban' && firstSelect) {
    return { supported: true, stackField: firstSelect };
  }
  return { supported: false };
}

function resolveEffectiveDefaultView(
  preferredView: string | undefined,
  kanbanSupport: { readonly supported: boolean }
): 'table' | 'kanban' {
  if (!kanbanSupport.supported) return 'table';
  if (preferredView === 'table') return 'table';
  return 'kanban';
}

function getPageCommands(
  currentMeta: DomainPageMetaLike | undefined,
  cmdMetaMap: Readonly<Record<string, DomainCommandMetaLike>>
): ReadonlyArray<DomainCommandMetaLike> {
  const out: DomainCommandMetaLike[] = [];
  const seen = new Set<string>();
  for (const act of currentMeta?.actions ?? []) {
    const cmd = cmdMetaMap[act.commandName];
    if (cmd && !seen.has(cmd.name)) {
      seen.add(cmd.name);
      out.push(cmd);
    }
  }
  return out;
}

function resolveCreateTriggerLabel(
  cmd: DomainCommandMetaLike,
  createCommands: ReadonlyArray<DomainCommandMetaLike>,
  metaMap: Readonly<Record<string, DomainEntityMetaLike>>
): string {
  const sameTargetCount = createCommands.filter((c) => c.targetEntity === cmd.targetEntity).length;
  if (sameTargetCount > 1) return cmd.name;
  const display = metaMap[cmd.targetEntity]?.displayName ?? cmd.targetEntity;
  return `+ ${display}`;
}

function findKanbanUpdateCommand(
  currentMeta: DomainPageMetaLike | undefined,
  cmdMetaMap: Readonly<Record<string, DomainCommandMetaLike>>,
  entityName: string,
  stackField: string
): DomainCommandMetaLike | undefined {
  const cmds = getPageCommands(currentMeta, cmdMetaMap).filter(
    (c) => c.targetEntity === entityName && c.fields.some((f) => f.name === stackField)
  );
  return cmds.find((c) => c.kind === 'update') ?? cmds.find((c) => c.kind === 'custom');
}

function findDrawerEntityActions(
  currentMeta: DomainPageMetaLike | undefined,
  cmdMetaMap: Readonly<Record<string, DomainCommandMetaLike>>,
  entityName: string
): ReadonlyArray<DomainCommandMetaLike> {
  const cmds = getPageCommands(currentMeta, cmdMetaMap).filter(
    (c) =>
      c.targetEntity === entityName &&
      (c.kind === 'update' ||
        c.kind === 'delete' ||
        (c.kind === 'custom' && c.fields.some((f) => f.name === 'id')))
  );
  return [...cmds].sort((a, b) => (a.kind === 'delete' ? 1 : 0) - (b.kind === 'delete' ? 1 : 0));
}

function resolveDrawerActionLabel(
  cmd: DomainCommandMetaLike,
  actions: ReadonlyArray<DomainCommandMetaLike>
): string {
  const sameKindCount = actions.filter((a) => a.kind === cmd.kind).length;
  if (cmd.kind === 'delete' && sameKindCount === 1) return 'Delete';
  if (cmd.kind === 'update' && sameKindCount === 1) return 'Edit';
  return cmd.name;
}

function normalizePrefillFieldValue(field: DomainCommandFieldMetaLike, raw: unknown): unknown {
  if (field.type !== 'link') return raw;
  if (Array.isArray(raw)) return raw.map(extractLinkItemKey);
  return extractLinkItemKey(raw);
}

function buildCommandPrefillValues(
  cmd: DomainCommandMetaLike,
  rec: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (rec.id !== undefined && rec.id !== null) out.id = rec.id;
  for (const field of cmd.fields) {
    const val = rec[field.name];
    if (val !== undefined && val !== null) {
      out[field.name] = normalizePrefillFieldValue(field, val);
    }
  }
  return out;
}

function collectDrawerFieldKeys(
  entityMeta: DomainEntityMetaLike | undefined,
  record: Readonly<Record<string, unknown>>
): ReadonlyArray<string> {
  const metaKeys = entityMeta ? Object.keys(entityMeta.fields) : [];
  const linkLabelSet = new Set(
    metaKeys.filter((k) => entityMeta?.fields[k]?.type === 'link').map((k) => `${k}Label`)
  );
  const extraKeys = Object.keys(record).filter(
    (k) => k !== 'id' && !metaKeys.includes(k) && !linkLabelSet.has(k)
  );
  return [...metaKeys, ...extraKeys];
}

function buildLocalWorkspaceSnapshot(
  initialData: object,
  currentMeta: DomainPageMetaLike | undefined
): Record<string, unknown> {
  const base = copyObjectToRecord(initialData);
  for (const pq of currentMeta?.queries ?? []) {
    if (base[pq.alias] !== undefined && base[pq.queryName] === undefined) {
      base[pq.queryName] = base[pq.alias];
    }
  }
  return base;
}

function buildKanbanMovePayload(
  cmd: DomainCommandMetaLike,
  row: Record<string, unknown>,
  stackField: string,
  nextStage: string
): Record<string, unknown> {
  const payload: Record<string, unknown> = { id: String(row.id), [stackField]: nextStage };
  for (const field of cmd.fields) {
    if (
      !field.optional &&
      field.name !== 'id' &&
      field.name !== stackField &&
      row[field.name] !== undefined &&
      row[field.name] !== null
    ) {
      payload[field.name] = normalizePrefillFieldValue(field, row[field.name]);
    }
  }
  return payload;
}

function GroupAggregateCard({
  dataset,
  entityLabel,
}: {
  readonly dataset: WorkspaceQueryDataset;
  readonly entityLabel: string;
}) {
  const sample = dataset.rows[0];
  if (!sample) return null;
  const keys = Object.keys(sample).filter((k) => k !== 'id');
  if (keys.length === 0) return null;
  const groupKey = keys.find((k) => typeof sample[k] !== 'number') ?? keys[0]!;
  const metricKeys = keys.filter((k) => k !== groupKey);
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-xs sm:col-span-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium tracking-wide text-slate-500 uppercase">
          {formatMetricLabel(dataset.alias)}
        </p>
        <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs tabular-nums text-slate-600">
          {entityLabel} · {dataset.rows.length}
        </span>
      </div>
      <div className="mt-2.5 flex flex-col gap-1.5">
        {dataset.rows.slice(0, 6).map((row, idx) => (
          <div
            key={`${String(row[groupKey] ?? idx)}-${idx}`}
            className="flex items-center justify-between gap-3 border-t border-slate-100 pt-1.5 text-xs first:border-t-0 first:pt-0"
          >
            <span className="font-medium text-slate-800">
              {formatFallbackValue(row[groupKey] ?? '—')}
            </span>
            <span className="tabular-nums text-slate-600">
              {metricKeys
                .map((mk) => `${formatMetricLabel(mk)}: ${formatFallbackValue(row[mk] ?? 0)}`)
                .join(' · ')}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function renderWorkspaceKpiCards(
  aggDatasets: ReadonlyArray<WorkspaceQueryDataset>,
  recordDatasets: ReadonlyArray<WorkspaceQueryDataset>,
  metaMap: Readonly<Record<string, DomainEntityMetaLike>>
): ReadonlyArray<ReactNode> {
  const items: ReactNode[] = [];
  for (const ds of aggDatasets) {
    const entityLabel = metaMap[ds.entityName]?.displayName ?? ds.entityName;
    if (ds.rows.length === 1) {
      const row = ds.rows[0]!;
      for (const [key, val] of Object.entries(row)) {
        if (key === 'id') continue;
        items.push(
          <DomainMetricCard
            key={`${ds.alias}-${key}`}
            label={formatMetricLabel(key)}
            value={toMetricCardValue(val)}
            sublabel={entityLabel}
          />
        );
      }
    } else if (ds.rows.length > 1) {
      items.push(<GroupAggregateCard key={ds.alias} dataset={ds} entityLabel={entityLabel} />);
    }
  }
  if (items.length > 0) return items;
  return recordDatasets
    .slice(0, 4)
    .map((ds) => (
      <DomainMetricCard
        key={`count-${ds.alias}`}
        label={metaMap[ds.entityName]?.displayName ?? ds.entityName}
        value={ds.rows.length}
        sublabel={ds.rows.length === 1 ? '1 record' : `${ds.rows.length} records`}
      />
    ));
}

function renderWorkspaceAccessDenied(accessError: string) {
  return (
    <section
      role="alert"
      data-domain-access-denied="true"
      className="mx-auto my-8 max-w-xl rounded-xl border border-amber-200 bg-amber-50 p-6 text-slate-900 shadow-sm"
    >
      <div className="flex items-start gap-3">
        <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-amber-100 text-sm font-semibold text-amber-900">
          403
        </span>
        <div>
          <h2 className="text-base font-semibold text-amber-950">Access Denied / 无权限访问</h2>
          <p className="mt-1 text-sm text-amber-900">{accessError}</p>
          <p className="mt-3 text-xs text-amber-800">
            Contact an administrator to update your member role or status, then refresh this page.
          </p>
        </div>
      </div>
    </section>
  );
}

function findLiveSelectedRow(
  selected: { readonly entity: string; readonly row: Record<string, unknown> } | null,
  activeDataset: WorkspaceQueryDataset | undefined
): Record<string, unknown> | null {
  if (!selected) return null;
  if (
    activeDataset &&
    activeDataset.entityName === selected.entity &&
    selected.row.id !== undefined
  ) {
    const fresh = activeDataset.rows.find((r) => r.id === selected.row.id);
    if (fresh) return fresh;
  }
  return selected.row;
}

function buildCommandLinkMetaMap(params: {
  readonly visibleFields: ReadonlyArray<DomainCommandFieldMetaLike>;
  readonly relationOptions: Readonly<Record<string, ReadonlyArray<DomainOptionItem>>> | undefined;
  readonly entityMetaMap: Readonly<Record<string, DomainEntityMetaLike>>;
  readonly queryMetaMap: Readonly<Record<string, DomainQueryMetaLike>>;
  readonly snapshotData: unknown;
}): Readonly<
  Record<
    string,
    {
      readonly linkOpts: ReadonlyArray<DomainOptionItem>;
      readonly hasSnapshotSource: boolean;
    }
  >
> {
  const { visibleFields, relationOptions, entityMetaMap, queryMetaMap, snapshotData } = params;
  const map: Record<
    string,
    {
      readonly linkOpts: ReadonlyArray<DomainOptionItem>;
      readonly hasSnapshotSource: boolean;
    }
  > = {};
  for (const field of visibleFields) {
    if (field.type !== 'link') continue;
    const targetEntity = field.relationTarget ?? field.linkTarget;
    const linkOpts =
      relationOptions?.[field.name] ??
      (targetEntity ? relationOptions?.[targetEntity] : undefined) ??
      (targetEntity
        ? resolveSnapshotLinkOptions(entityMetaMap, queryMetaMap, snapshotData, targetEntity)
        : []);
    const hasSnapshotSource =
      Boolean(relationOptions?.[field.name]) ||
      Boolean(targetEntity && relationOptions?.[targetEntity]) ||
      Boolean(targetEntity && findSnapshotQueryForEntity(queryMetaMap, targetEntity));
    map[field.name] = { linkOpts, hasSnapshotSource };
  }
  return map;
}

function buildWorkspacePageViewModel(params: {
  readonly currentMeta: DomainPageMetaLike | undefined;
  readonly entityMetaMap: Readonly<Record<string, DomainEntityMetaLike>>;
  readonly cmdMetaMap: Readonly<Record<string, DomainCommandMetaLike>>;
  readonly queryMeta: Readonly<Record<string, DomainQueryMetaLike>>;
  readonly dataRecord: Readonly<Record<string, unknown>>;
  readonly appData: unknown;
  readonly activeAlias: string;
  readonly defaultView: string | undefined;
  readonly viewModeOverride: 'table' | 'kanban' | null;
  readonly selectedState: { readonly entity: string; readonly row: Record<string, unknown> } | null;
}) {
  const {
    currentMeta,
    entityMetaMap,
    cmdMetaMap,
    queryMeta,
    dataRecord,
    appData,
    activeAlias,
    defaultView,
    viewModeOverride,
    selectedState,
  } = params;
  const datasets = collectPageDatasets(currentMeta, queryMeta, dataRecord);
  const recordDatasets = orderRecordDatasets(datasets, currentMeta?.primaryEntity);
  const aggDatasets = datasets.filter((d) => d.kind === 'aggregate');
  const activeDataset = recordDatasets.find((d) => d.alias === activeAlias) ?? recordDatasets[0];
  const activeEntityMeta = activeDataset ? entityMetaMap[activeDataset.entityName] : undefined;
  const preferredDefault = defaultView ?? currentMeta?.defaultView;
  const kanbanSupport = resolveKanbanSupport(activeEntityMeta, preferredDefault);
  const effectiveDefaultView = resolveEffectiveDefaultView(preferredDefault, kanbanSupport);
  const activeViewMode = kanbanSupport.supported
    ? (viewModeOverride ?? effectiveDefaultView)
    : 'table';
  const relationOptions = buildAutoRelationOptions(
    entityMetaMap,
    queryMeta,
    dataRecord,
    appData,
    currentMeta?.queries
  );
  const createCommands = getPageCommands(currentMeta, cmdMetaMap).filter(
    (c) => c.kind === 'create'
  );
  const kanbanMoveCommand =
    activeDataset && kanbanSupport.stackField
      ? findKanbanUpdateCommand(
          currentMeta,
          cmdMetaMap,
          activeDataset.entityName,
          kanbanSupport.stackField
        )
      : undefined;
  const liveSelectedRow = findLiveSelectedRow(selectedState, activeDataset);
  const drawerActions = selectedState
    ? findDrawerEntityActions(currentMeta, cmdMetaMap, selectedState.entity)
    : [];
  return {
    recordDatasets,
    aggDatasets,
    activeDataset,
    kanbanSupport,
    activeViewMode,
    relationOptions,
    createCommands,
    kanbanMoveCommand,
    liveSelectedRow,
    drawerActions,
  };
}

function useNoopPathname(): string | undefined {
  return undefined;
}

function useNoopRefresh(): (() => void) | undefined {
  return undefined;
}

function useNoopLinkPending(_href: string): boolean {
  return false;
}

const NOOP_INVALIDATE_COMMAND = (): void => undefined;

function useNoopInvalidateCommand(): (commandName?: string, pageName?: string) => void {
  return NOOP_INVALIDATE_COMMAND;
}

function DefaultNavLink({ href, className, onClick, children }: DomainUiLinkProps) {
  return (
    <a href={href} className={className} onClick={onClick}>
      {children}
    </a>
  );
}

export function createDomainUi<
  TEntityName extends string = string,
  TCommandName extends string = string,
  TSnapshot = DomainAppSnapshotData,
  THasSnapshot extends boolean = boolean,
  TPageName extends string = string,
>(
  config: CreateDomainUiConfig<TEntityName, TCommandName, TSnapshot, TPageName>
): DomainUiKit<TEntityName, TCommandName, TSnapshot, THasSnapshot, TPageName> {
  const {
    meta,
    commandMeta,
    queryMeta,
    pageMeta,
    QueryProvider,
    useSnapshot,
    useCommand,
    navigation,
    useInvalidateCommand,
  } = config;
  const NavLink = navigation?.Link ?? DefaultNavLink;
  const useNavPathname = navigation?.usePathname ?? useNoopPathname;
  const useNavRefresh = navigation?.useRefresh ?? useNoopRefresh;
  const useNavLinkPending = navigation?.useLinkPending ?? useNoopLinkPending;
  const useCommandInvalidator = useInvalidateCommand ?? useNoopInvalidateCommand;
  const DomainAppContext = createContext<DomainAppSnapshotState<TSnapshot> | null>(null);
  const DomainFallbackContext = createContext<DomainAppSnapshotState<DomainAppSnapshotData> | null>(
    null
  );
  const useCmdHook = useCommand ?? useNoopCommand;
  const entityMetaMap = toStringKeyRecord(meta);
  const cmdMetaMap = toStringKeyRecord(commandMeta);
  const pageMetaMap = toStringKeyRecord(pageMeta);

  const getEntityMeta = (entity: string): DomainEntityMetaLike | undefined => entityMetaMap[entity];

  const getEntityFieldMeta = (entity: string, field: string): DomainFieldMetaLike | undefined =>
    getEntityMeta(entity)?.fields[field];

  function DomainSnapshotStateProvider({
    initialSnapshot,
    children,
  }: {
    readonly initialSnapshot: TSnapshot;
    readonly children: ReactNode;
  }) {
    const snapshot = useSnapshot!(initialSnapshot);
    return <DomainAppContext.Provider value={snapshot}>{children}</DomainAppContext.Provider>;
  }

  function DomainStaticStateProvider({
    initialSnapshot,
    children,
  }: {
    readonly initialSnapshot: TSnapshot;
    readonly children: ReactNode;
  }) {
    const state = useMemo<DomainAppSnapshotState<TSnapshot>>(
      () => ({ data: initialSnapshot, isFetching: false, refetchAll: EMPTY_REFETCH }),
      [initialSnapshot]
    );
    return <DomainAppContext.Provider value={state}>{children}</DomainAppContext.Provider>;
  }

  function DomainFallbackStaticProvider({
    initialSnapshot,
    children,
  }: {
    readonly initialSnapshot: Readonly<Record<string, unknown>>;
    readonly children: ReactNode;
  }) {
    const state = useMemo<DomainAppSnapshotState<DomainAppSnapshotData>>(() => {
      const normalized: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
      for (const [k, v] of Object.entries(initialSnapshot)) {
        if (Array.isArray(v)) {
          normalized[k] = toRecordArray(v);
        }
      }
      return { data: normalized, isFetching: false, refetchAll: EMPTY_REFETCH };
    }, [initialSnapshot]);
    return (
      <DomainFallbackContext.Provider value={state}>{children}</DomainFallbackContext.Provider>
    );
  }

  function DomainAppProvider({
    initialSnapshot,
    children,
  }: {
    readonly initialSnapshot?: TSnapshot;
    readonly children: ReactNode;
  }) {
    const inner =
      initialSnapshot !== undefined ? (
        useSnapshot ? (
          <DomainSnapshotStateProvider initialSnapshot={initialSnapshot}>
            {children}
          </DomainSnapshotStateProvider>
        ) : (
          <DomainStaticStateProvider initialSnapshot={initialSnapshot}>
            {children}
          </DomainStaticStateProvider>
        )
      ) : (
        <DomainFallbackStaticProvider initialSnapshot={EMPTY_SNAPSHOT}>
          {children}
        </DomainFallbackStaticProvider>
      );
    return QueryProvider ? <QueryProvider>{inner}</QueryProvider> : inner;
  }

  function useDomainAppSnapshot(): DomainAppSnapshotState<TSnapshot> {
    const ctx = useContext(DomainAppContext);
    if (!ctx) {
      throw new Error('useDomainAppSnapshot must be used inside <DomainAppProvider>.');
    }
    return ctx;
  }

  function resolveFieldDisplayLink(
    field: string,
    rawValue: unknown,
    rec: Record<string, unknown> | undefined,
    fieldMeta: DomainFieldMetaLike | undefined,
    appCtx: { readonly data: unknown } | null
  ): unknown {
    const explicitLabel = rec?.[`${field}Label`];
    if (hasExplicitLabel(explicitLabel)) return explicitLabel;
    if (fieldMeta?.relationTarget && appCtx && rawValue !== undefined && rawValue !== null) {
      return resolveSnapshotLinkDisplay(
        entityMetaMap,
        queryMeta,
        appCtx.data,
        fieldMeta.relationTarget,
        rawValue
      );
    }
    return rawValue;
  }

  function DomainFieldValue({ entity, field, value, row }: DomainFieldValueProps<TEntityName>) {
    const appCtx = useContext(DomainAppContext) ?? useContext(DomainFallbackContext);
    const fieldMeta = getEntityFieldMeta(entity, field);
    const rec = isRec(row) ? row : row ? copyObjectToRecord(row) : undefined;
    const rawValue = value !== undefined ? value : rec?.[field];
    const effectiveKind = resolveValueKind(fieldMeta);

    if (effectiveKind === 'checkbox' || effectiveKind === 'boolean') {
      return (
        <span className={rawValue ? 'font-semibold text-emerald-600' : 'text-slate-400'}>
          {rawValue ? '✓' : '—'}
        </span>
      );
    }

    if (effectiveKind === 'link') {
      return renderLinkBadgeValue(resolveFieldDisplayLink(field, rawValue, rec, fieldMeta, appCtx));
    }

    if (effectiveKind === 'singleSelect' || effectiveKind === 'multipleSelect') {
      return renderSelectBadges(rawValue, effectiveKind, fieldMeta?.choices);
    }

    const isTabular =
      effectiveKind === 'number' || effectiveKind === 'rating' || effectiveKind === 'date';
    return (
      <span className={isTabular ? 'tabular-nums text-slate-700' : 'text-slate-800'}>
        {formatDomainValue(rawValue, fieldMeta)}
      </span>
    );
  }

  function WorkspaceNavTabLink({
    tab,
    href,
    tabClass,
    isClickPending,
    onNavigate,
  }: {
    readonly tab: DomainWorkspaceTab;
    readonly href: string;
    readonly tabClass: string;
    readonly isClickPending: boolean;
    readonly onNavigate: (href: string) => void;
  }) {
    const hookPending = useNavLinkPending(href);
    const pending = isClickPending || hookPending;
    return (
      <NavLink href={href} className={tabClass} onClick={() => onNavigate(href)}>
        <span>{tab.label}</span>
        {pending ? (
          <span
            aria-hidden="true"
            data-domain-tab-pending="true"
            className="h-1.5 w-1.5 animate-pulse rounded-full bg-current opacity-70"
          />
        ) : null}
        {tab.requiresAuth ? (
          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
            Auth
          </span>
        ) : null}
        {tab.badge !== undefined ? (
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs tabular-nums text-slate-600">
            {tab.badge}
          </span>
        ) : null}
      </NavLink>
    );
  }

  function WorkspaceTabButton<TTab extends string>({
    tab,
    tabClass,
    isClickPending,
    onNavigate,
    onTabChange,
  }: {
    readonly tab: DomainWorkspaceTab<TTab>;
    readonly tabClass: string;
    readonly isClickPending: boolean;
    readonly onNavigate: (href: string) => void;
    readonly onTabChange?: (tab: TTab) => void;
  }) {
    if (tab.href) {
      return (
        <WorkspaceNavTabLink
          tab={tab}
          href={tab.href}
          tabClass={tabClass}
          isClickPending={isClickPending}
          onNavigate={onNavigate}
        />
      );
    }
    return (
      <button type="button" onClick={() => onTabChange?.(tab.id)} className={tabClass}>
        <span>{tab.label}</span>
        {tab.requiresAuth ? (
          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
            Auth
          </span>
        ) : null}
        {tab.badge !== undefined ? (
          <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs tabular-nums text-slate-600">
            {tab.badge}
          </span>
        ) : null}
      </button>
    );
  }

  function WorkspaceShellHeader({
    title,
    subtitle,
    actions,
    isFetching,
  }: {
    readonly title: string;
    readonly subtitle?: string;
    readonly actions?: ReactNode;
    readonly isFetching?: boolean;
  }) {
    return (
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-6 py-4">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-xl font-semibold tracking-tight text-slate-900">{title}</h1>
            {isFetching ? (
              <span className="inline-flex items-center rounded-full bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700">
                Syncing...
              </span>
            ) : null}
          </div>
          {subtitle ? <p className="mt-0.5 text-sm text-slate-500">{subtitle}</p> : null}
        </div>
        {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
      </div>
    );
  }

  function DomainWorkspaceShell<TTab extends string = string>({
    title,
    subtitle,
    tabs,
    activeTab,
    activeHref,
    onTabChange,
    actions,
    hideHeader = false,
    hideTabs = false,
    children,
  }: DomainWorkspaceShellProps<TTab>) {
    const appCtx = useContext(DomainAppContext);
    const [pendingNav, setPendingNav] = useState<{
      readonly href: string;
      readonly fromHref: string | undefined;
    } | null>(null);
    const showHeaderRow = !hideHeader;
    const showNavTabs = !hideTabs && tabs.length > 0;
    const handleTabNavigate = (href: string) => {
      if (href !== activeHref) {
        setPendingNav({ href, fromHref: activeHref });
      }
    };
    return (
      <div className="min-h-screen bg-slate-50 text-slate-900">
        {showHeaderRow || showNavTabs ? (
          <header className="border-b border-slate-200 bg-white">
            {showHeaderRow ? (
              <WorkspaceShellHeader
                title={title}
                subtitle={subtitle}
                actions={actions}
                isFetching={appCtx?.isFetching}
              />
            ) : null}
            {showNavTabs ? (
              <nav
                className="mx-auto flex max-w-7xl gap-1 overflow-x-auto px-6"
                aria-label="Workspace views"
              >
                {tabs.map((tab) => {
                  const active = (tab.href && activeHref === tab.href) || tab.id === activeTab;
                  const tabClass = `inline-flex items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-medium whitespace-nowrap transition-colors ${
                    active
                      ? 'border-slate-900 text-slate-900'
                      : 'border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700'
                  }`;
                  const isClickPending =
                    !active && pendingNav?.href === tab.href && pendingNav?.fromHref === activeHref;
                  return (
                    <WorkspaceTabButton
                      key={tab.id}
                      tab={tab}
                      tabClass={tabClass}
                      isClickPending={isClickPending}
                      onNavigate={handleTabNavigate}
                      onTabChange={onTabChange}
                    />
                  );
                })}
              </nav>
            ) : null}
          </header>
        ) : null}
        <main className="mx-auto max-w-7xl px-6 py-6">{children}</main>
      </div>
    );
  }

  function resolveTableCanGoNext(
    pagination: DomainEntityTableProps['pagination'],
    rowCount: number,
    totalPages: number | undefined
  ): boolean {
    if (!pagination) return false;
    if (pagination.hasNextPage !== undefined) return pagination.hasNextPage;
    if (totalPages !== undefined) return pagination.page < totalPages;
    return rowCount >= pagination.pageSize;
  }

  function rowMatchesTableFilter(
    rec: Record<string, unknown>,
    entity: TEntityName,
    columns: ReadonlyArray<string>,
    filterField: string | undefined,
    selectedChoice: string,
    query: string
  ): boolean {
    if (
      filterField &&
      selectedChoice !== '__all__' &&
      String(rec[filterField] ?? '') !== selectedChoice
    ) {
      return false;
    }
    if (!query) return true;
    return columns.some((col) => {
      const labelVal = rec[`${col}Label`];
      const text = `${formatDomainValue(rec[col], getEntityFieldMeta(entity, col))} ${
        labelVal !== undefined ? String(labelVal) : ''
      }`.toLowerCase();
      return text.includes(query);
    });
  }

  function TableFilterBar({
    filterChoices,
    selectedChoice,
    onSelectChoice,
  }: {
    readonly filterChoices: ReadonlyArray<string>;
    readonly selectedChoice: string;
    readonly onSelectChoice: (choice: string) => void;
  }) {
    if (filterChoices.length === 0) return null;
    const chipClass = (isSelected: boolean) =>
      `rounded-full px-2.5 py-1 text-xs font-medium transition-colors ${
        isSelected
          ? 'bg-slate-900 text-white'
          : 'bg-white text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100'
      }`;
    return (
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-100 bg-slate-50/60 px-4 py-2">
        <button
          type="button"
          onClick={() => onSelectChoice('__all__')}
          className={chipClass(selectedChoice === '__all__')}
        >
          All
        </button>
        {filterChoices.map((choice) => (
          <button
            key={choice}
            type="button"
            onClick={() => onSelectChoice(choice)}
            className={chipClass(selectedChoice === choice)}
          >
            {choice}
          </button>
        ))}
      </div>
    );
  }

  function TablePaginationBar({
    pagination,
    totalPages,
    canGoNext,
  }: {
    readonly pagination: NonNullable<DomainEntityTableProps['pagination']>;
    readonly totalPages: number | undefined;
    readonly canGoNext: boolean;
  }) {
    return (
      <div
        data-domain-table-pagination="true"
        className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50/50 px-4 py-2.5 text-xs text-slate-600"
      >
        <span className="tabular-nums">
          Page {pagination.page}
          {totalPages !== undefined ? ` of ${totalPages}` : ''}
          {pagination.totalCount !== undefined ? ` · ${pagination.totalCount} total` : ''}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={pagination.page <= 1}
            onClick={() => pagination.onPageChange(Math.max(1, pagination.page - 1))}
            className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Previous
          </button>
          <button
            type="button"
            disabled={!canGoNext}
            onClick={() => pagination.onPageChange(pagination.page + 1)}
            className="rounded-md border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Next
          </button>
        </div>
      </div>
    );
  }

  function DomainEntityTable<
    TEntity extends TEntityName = TEntityName,
    TRow extends object = Record<string, unknown>,
  >({
    entity,
    rows,
    columns,
    title,
    searchPlaceholder,
    searchValue,
    onSearchChange,
    filterField,
    onRowClick,
    renderRowActions,
    headerActions,
    pagination,
    emptyText,
  }: DomainEntityTableProps<TEntity, TRow>) {
    const [search, setSearch] = useState('');
    const isServerSearch = onSearchChange !== undefined;
    const activeSearch = isServerSearch ? (searchValue ?? search) : search;
    const deferredSearch = useDeferredValue(activeSearch);
    const [selectedChoice, setSelectedChoice] = useState<string>('__all__');
    const entityMeta = getEntityMeta(entity);

    const resolvedColumns = useMemo(
      () => resolveTableColumns(columns, entityMeta, rows),
      [columns, entityMeta, rows]
    );
    const resolvedFilterField = useMemo(
      () => resolveAutoFilterField(filterField, entityMeta, resolvedColumns),
      [entityMeta, filterField, resolvedColumns]
    );
    const filterChoices = useMemo(
      () =>
        resolvedFilterField ? (getEntityFieldMeta(entity, resolvedFilterField)?.choices ?? []) : [],
      [entity, resolvedFilterField]
    );

    const filteredRows = useMemo(() => {
      const q = isServerSearch ? '' : deferredSearch.trim().toLowerCase();
      return rows.filter((row) =>
        rowMatchesTableFilter(
          isRec(row) ? row : copyObjectToRecord(row),
          entity,
          resolvedColumns,
          resolvedFilterField,
          selectedChoice,
          q
        )
      );
    }, [
      deferredSearch,
      entity,
      isServerSearch,
      resolvedColumns,
      resolvedFilterField,
      rows,
      selectedChoice,
    ]);

    const totalPages =
      pagination?.totalCount !== undefined && pagination.pageSize > 0
        ? Math.max(1, Math.ceil(pagination.totalCount / pagination.pageSize))
        : undefined;
    const canGoNext = resolveTableCanGoNext(pagination, rows.length, totalPages);

    return (
      <section className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-900">
              {title ?? entityMeta?.displayName ?? entity}
            </h2>
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs tabular-nums text-slate-600">
              {pagination?.totalCount ?? filteredRows.length}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={activeSearch}
              onChange={(e) => {
                setSearch(e.target.value);
                onSearchChange?.(e.target.value);
              }}
              placeholder={searchPlaceholder ?? `Search ${entityMeta?.displayName ?? entity}...`}
              className="w-56 rounded-lg border border-slate-200 bg-slate-50 px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-400 focus:bg-white focus:outline-none"
            />
            {headerActions}
          </div>
        </div>
        {resolvedFilterField ? (
          <TableFilterBar
            filterChoices={filterChoices}
            selectedChoice={selectedChoice}
            onSelectChoice={setSelectedChoice}
          />
        ) : null}
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500">
                {resolvedColumns.map((col) => (
                  <th key={col} className="px-4 py-2.5 font-medium whitespace-nowrap">
                    {getEntityFieldMeta(entity, col)?.label ?? col}
                  </th>
                ))}
                {renderRowActions ? (
                  <th className="px-4 py-2.5 text-right font-medium">Actions</th>
                ) : null}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredRows.length === 0 ? (
                <tr>
                  <td
                    colSpan={resolvedColumns.length + (renderRowActions ? 1 : 0)}
                    className="px-4 py-8 text-center text-sm text-slate-500"
                  >
                    {emptyText ?? 'No records found.'}
                  </td>
                </tr>
              ) : (
                filteredRows.map((row, idx) => {
                  const rec = isRec(row) ? row : copyObjectToRecord(row);
                  const rowKey =
                    rec.id !== undefined && rec.id !== null ? String(rec.id) : String(idx);
                  return (
                    <tr
                      key={rowKey}
                      onClick={onRowClick ? () => onRowClick(row) : undefined}
                      className={
                        onRowClick ? 'cursor-pointer hover:bg-slate-50/80' : 'hover:bg-slate-50/50'
                      }
                    >
                      {resolvedColumns.map((col) => (
                        <td key={col} className="px-4 py-2.5 align-middle">
                          <DomainFieldValue
                            entity={entity}
                            field={col}
                            value={rec[col]}
                            row={row}
                          />
                        </td>
                      ))}
                      {renderRowActions ? (
                        <td
                          className="px-4 py-2.5 text-right align-middle"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {renderRowActions(row)}
                        </td>
                      ) : null}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        {pagination ? (
          <TablePaginationBar
            pagination={pagination}
            totalPages={totalPages}
            canGoNext={canGoNext}
          />
        ) : null}
      </section>
    );
  }

  function DomainKanban<
    TEntity extends TEntityName = TEntityName,
    TRow extends object = Record<string, unknown>,
  >({
    entity,
    rows,
    stackField,
    titleField,
    subtitleFields,
    valueField,
    onMove,
    onCardClick,
  }: DomainKanbanProps<TEntity, TRow>) {
    const entityMeta = getEntityMeta(entity);

    const resolvedStackField = useMemo(() => {
      if (stackField) return stackField;
      const kanbanView = entityMeta?.views.find((v) => v.type === 'kanban');
      const viewField = kanbanView?.stackField ?? kanbanView?.groupBy;
      if (viewField) return viewField;
      const fields = entityMeta ? Object.values(entityMeta.fields) : [];
      return fields.find((f) => f.type === 'singleSelect')?.name ?? '';
    }, [entityMeta, stackField]);

    const stages = useMemo(() => {
      const fieldChoices = resolvedStackField
        ? getEntityFieldMeta(entity, resolvedStackField)?.choices
        : undefined;
      if (fieldChoices && fieldChoices.length > 0) return fieldChoices;
      const seen: string[] = [];
      for (const row of rows) {
        const val = String(readObjProp(row, resolvedStackField) ?? '');
        if (val && !seen.includes(val)) seen.push(val);
      }
      return seen.length > 0 ? seen : ['Default'];
    }, [entity, resolvedStackField, rows]);

    const resolvedTitleField = titleField ?? entityMeta?.primaryField ?? 'name';

    const resolvedSubtitleFields = useMemo(() => {
      if (subtitleFields) return subtitleFields;
      const allMetaFields = entityMeta ? Object.keys(entityMeta.fields) : [];
      const sample = rows[0] ? copyObjectToRecord(rows[0]) : undefined;
      return allMetaFields
        .filter((f) => f !== resolvedTitleField && f !== resolvedStackField && f !== 'id')
        .filter((f) => !sample || f in sample)
        .slice(0, 3);
    }, [entityMeta, resolvedStackField, resolvedTitleField, rows, subtitleFields]);

    const grouped = useMemo(() => {
      const buckets = new Map<string, TRow[]>(stages.map((s) => [s, []]));
      const extra: TRow[] = [];
      for (const row of rows) {
        const stageVal = resolvedStackField
          ? String(readObjProp(row, resolvedStackField) ?? '')
          : '';
        const bucket = buckets.get(stageVal);
        if (bucket) bucket.push(row);
        else extra.push(row);
      }
      const cols = stages.map((stage) => ({ stage, items: buckets.get(stage) ?? [] }));
      if (extra.length > 0) cols.push({ stage: 'Unassigned', items: extra });
      return cols;
    }, [resolvedStackField, rows, stages]);

    return (
      <div className="flex gap-4 overflow-x-auto pb-2">
        {grouped.map((col) => {
          const valueSum = valueField
            ? col.items.reduce((acc, item) => {
                const n = Number(readObjProp(item, valueField) ?? 0);
                return acc + (Number.isFinite(n) ? n : 0);
              }, 0)
            : undefined;
          return (
            <div
              key={col.stage}
              className="flex min-w-[260px] flex-1 flex-col rounded-xl border border-slate-200 bg-slate-50/70 p-3"
            >
              <div className="mb-3 flex items-center justify-between gap-2 px-1">
                <div className="flex items-center gap-2">
                  <h3 className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
                    {col.stage}
                  </h3>
                  <span className="rounded-full bg-white px-2 py-0.5 text-xs font-medium tabular-nums text-slate-600 ring-1 ring-slate-200">
                    {col.items.length}
                  </span>
                </div>
                {valueSum !== undefined ? (
                  <span className="text-xs font-medium tabular-nums text-slate-500">
                    {valueSum.toLocaleString()}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-col gap-2.5">
                {col.items.map((row, idx) => {
                  const rec = isRec(row) ? row : copyObjectToRecord(row);
                  const cardKey =
                    rec.id !== undefined && rec.id !== null ? String(rec.id) : String(idx);
                  const titleText = String(rec[resolvedTitleField] ?? cardKey);
                  const currentStage = resolvedStackField
                    ? String(rec[resolvedStackField] ?? '')
                    : '';
                  return (
                    <div
                      key={cardKey}
                      onClick={onCardClick ? () => onCardClick(row) : undefined}
                      className={`rounded-lg border border-slate-200 bg-white p-3 shadow-xs ${
                        onCardClick ? 'cursor-pointer hover:border-slate-300' : ''
                      }`}
                    >
                      <p className="text-sm font-medium text-slate-900">{titleText}</p>
                      {resolvedSubtitleFields.length > 0 ? (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                          {resolvedSubtitleFields.map((sf) => (
                            <DomainFieldValue
                              key={sf}
                              entity={entity}
                              field={sf}
                              value={rec[sf]}
                              row={row}
                            />
                          ))}
                        </div>
                      ) : null}
                      {onMove ? (
                        <div
                          className="mt-2.5 border-t border-slate-100 pt-2"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <select
                            aria-label={`Move ${titleText}`}
                            value={currentStage}
                            onChange={(e) => void onMove(row, e.target.value)}
                            className="w-full rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-xs text-slate-700 focus:border-slate-400 focus:bg-white focus:outline-none"
                          >
                            {stages.map((stageOpt) => (
                              <option key={stageOpt} value={stageOpt}>
                                {stageOpt}
                              </option>
                            ))}
                          </select>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    );
  }

  function DomainCommandForm<TCommand extends TCommandName = TCommandName>({
    command,
    defaultValues,
    hiddenFields,
    submitLabel,
    relationOptions,
    onSuccess,
    onCancel,
  }: DomainCommandFormProps<TCommand>) {
    if (!isRecordKey(commandMeta, command)) {
      return <p className="text-sm text-rose-600">Unknown command: {command}</p>;
    }
    return (
      <DomainCommandFormInner
        commandKey={command}
        cmdMeta={commandMeta[command]}
        defaultValues={defaultValues}
        hiddenFields={hiddenFields}
        submitLabel={submitLabel}
        relationOptions={relationOptions}
        onSuccess={onSuccess}
        onCancel={onCancel}
      />
    );
  }

  function DomainCommandFormInner<TCommand extends TCommandName = TCommandName>({
    commandKey: command,
    cmdMeta,
    defaultValues,
    hiddenFields,
    submitLabel,
    relationOptions,
    onSuccess,
    onCancel,
  }: Omit<DomainCommandFormProps<TCommand>, 'command'> & {
    readonly commandKey: TCommandName;
    readonly cmdMeta: DomainCommandMetaLike;
  }) {
    const appCtx = useContext(DomainAppContext) ?? useContext(DomainFallbackContext);
    const defaultValuesRef = useRef(defaultValues);
    defaultValuesRef.current = defaultValues;
    const defaultKey = JSON.stringify(defaultValues ?? {});
    const [values, setValues] = useState<Record<string, unknown>>(() =>
      buildInitialCommandValues(cmdMeta, defaultValues)
    );

    useEffect(() => {
      setValues(buildInitialCommandValues(cmdMeta, defaultValuesRef.current));
    }, [cmdMeta, command, defaultKey]);

    const mutation = useCmdHook(command, {
      onSuccess: (data) => {
        onSuccess?.(data);
      },
    });

    const hiddenSet = useMemo(() => new Set(hiddenFields ?? []), [hiddenFields]);
    const visibleFields = useMemo(
      () => cmdMeta.fields.filter((f) => !hiddenSet.has(f.name)),
      [cmdMeta, hiddenSet]
    );
    const linkOptionsMap = useMemo(
      () =>
        buildCommandLinkMetaMap({
          visibleFields,
          relationOptions,
          entityMetaMap,
          queryMetaMap: queryMeta,
          snapshotData: appCtx?.data,
        }),
      [visibleFields, relationOptions, appCtx?.data]
    );

    const setField = (name: string, nextValue: unknown) => {
      setValues((prev) => ({ ...prev, [name]: nextValue }));
    };

    const toggleArrayValue = (name: string, item: string) => {
      setValues((prev) => {
        const current = toStringArray(prev[name]);
        const next = current.includes(item)
          ? current.filter((x) => x !== item)
          : [...current, item];
        return { ...prev, [name]: next };
      });
    };

    const handleSubmit = async (e: { preventDefault(): void }) => {
      e.preventDefault();
      await mutation.execute(buildCommandPayload(cmdMeta, values, defaultValues));
    };

    return (
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4">
        {mutation.error ? (
          <div
            role="alert"
            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800"
          >
            <strong className="font-semibold">{mutation.error._tag}:</strong>{' '}
            {mutation.error.message}
          </div>
        ) : null}
        {visibleFields.map((field) => {
          const val = values[field.name];
          const linkMeta = linkOptionsMap[field.name];
          const linkOpts = linkMeta?.linkOpts ?? [];
          const hasSnapshotSource = linkMeta?.hasSnapshotSource ?? false;

          if (field.type === 'checkbox') {
            return (
              <label
                key={field.name}
                className="flex items-center gap-2 text-sm font-medium text-slate-700"
              >
                <input
                  type="checkbox"
                  checked={Boolean(val)}
                  onChange={(e) => setField(field.name, e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-slate-900"
                />
                <span>{field.label}</span>
              </label>
            );
          }

          return (
            <div key={field.name} className="flex flex-col gap-1.5">
              <label
                htmlFor={`cmd-${command}-${field.name}`}
                className="text-xs font-medium text-slate-700"
              >
                {field.label}
                {!field.optional ? <span className="ml-0.5 text-rose-500">*</span> : null}
              </label>
              {renderCommandFieldControl({
                command,
                field,
                val,
                linkOpts,
                hasSnapshotSource,
                setField,
                toggleArrayValue,
              })}
            </div>
          );
        })}
        <div className="flex items-center justify-end gap-2 pt-2">
          {onCancel ? (
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
          ) : null}
          <button
            type="submit"
            disabled={mutation.isPending}
            className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 disabled:opacity-50"
          >
            {mutation.isPending ? 'Saving...' : (submitLabel ?? command)}
          </button>
        </div>
      </form>
    );
  }

  function DomainCommandDialog<TCommand extends TCommandName = TCommandName>({
    command,
    triggerLabel,
    title,
    defaultValues,
    hiddenFields,
    submitLabel,
    relationOptions,
    onSuccess,
  }: DomainCommandDialogProps<TCommand>) {
    const [open, setOpen] = useState(false);
    const labelText = triggerLabel ?? command;

    return (
      <>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="rounded-lg bg-slate-900 px-3.5 py-2 text-sm font-medium text-white hover:bg-slate-800"
        >
          {labelText}
        </button>
        {open ? (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
            <div
              role="dialog"
              aria-modal="true"
              className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-5 shadow-xl"
            >
              <div className="mb-4 flex items-center justify-between gap-3">
                <h2 className="text-base font-semibold text-slate-900">{title ?? labelText}</h2>
                <button
                  type="button"
                  aria-label="Close"
                  onClick={() => setOpen(false)}
                  className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
                >
                  ✕
                </button>
              </div>
              <DomainCommandForm
                command={command}
                defaultValues={defaultValues}
                hiddenFields={hiddenFields}
                submitLabel={submitLabel}
                relationOptions={relationOptions}
                onCancel={() => setOpen(false)}
                onSuccess={(data) => {
                  setOpen(false);
                  onSuccess?.(data);
                }}
              />
            </div>
          </div>
        ) : null}
      </>
    );
  }

  function DomainRecordDrawer({
    entity,
    record,
    actions,
    relationOptions,
    onClose,
    onMutationSuccess,
  }: {
    readonly entity: string;
    readonly record: Record<string, unknown>;
    readonly actions: ReadonlyArray<DomainCommandMetaLike>;
    readonly relationOptions: Readonly<Record<string, ReadonlyArray<DomainOptionItem>>>;
    readonly onClose: () => void;
    readonly onMutationSuccess: (commandName?: string) => void;
  }) {
    const entityMeta = getEntityMeta(entity);
    const primaryKey = entityMeta?.primaryField ?? 'name';
    const recordTitle = String(
      record[primaryKey] ?? record.title ?? record.name ?? record.id ?? entity
    );
    const fieldKeys = collectDrawerFieldKeys(entityMeta, record);
    return (
      <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/35" onClick={onClose}>
        <div
          role="dialog"
          aria-modal="true"
          className="flex h-full w-full max-w-xl flex-col overflow-y-auto border-l border-slate-200 bg-white p-6 shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="mb-5 flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
            <div>
              <span className="inline-flex items-center rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-600">
                {entityMeta?.displayName ?? entity}
              </span>
              <h2 className="mt-1.5 text-lg font-semibold text-slate-900">{recordTitle}</h2>
            </div>
            <button
              type="button"
              aria-label="Close"
              onClick={onClose}
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            >
              ✕
            </button>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {fieldKeys.map((fk) => (
              <div key={fk} className="rounded-lg border border-slate-100 bg-slate-50/70 p-3">
                <p className="text-xs font-medium text-slate-500">
                  {entityMeta?.fields[fk]?.label ?? fk}
                </p>
                <div className="mt-1 text-sm text-slate-900">
                  {isRecordKey(meta, entity) ? (
                    <DomainFieldValue entity={entity} field={fk} value={record[fk]} row={record} />
                  ) : (
                    formatDomainValue(record[fk])
                  )}
                </div>
              </div>
            ))}
          </div>
          {actions.length > 0 ? (
            <div className="mt-6 flex flex-wrap items-center justify-end gap-2 border-t border-slate-200 pt-4">
              {actions.map((cmd) => {
                const actionLabel = resolveDrawerActionLabel(cmd, actions);
                if (!isRecordKey(commandMeta, cmd.name)) return null;
                return (
                  <DomainCommandDialog
                    key={cmd.name}
                    command={cmd.name}
                    triggerLabel={actionLabel}
                    title={`${actionLabel} ${entityMeta?.displayName ?? entity}`}
                    defaultValues={buildCommandPrefillValues(cmd, record)}
                    hiddenFields={['id']}
                    submitLabel={cmd.kind === 'delete' ? 'Delete' : 'Save'}
                    relationOptions={relationOptions}
                    onSuccess={() => {
                      if (cmd.kind === 'delete') onClose();
                      onMutationSuccess(cmd.name);
                    }}
                  />
                );
              })}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  function renderWorkspaceDatasetSection(params: {
    readonly recordDatasets: ReadonlyArray<WorkspaceQueryDataset>;
    readonly activeDataset: WorkspaceQueryDataset;
    readonly activeViewMode: 'table' | 'kanban';
    readonly kanbanSupport: { readonly supported: boolean; readonly stackField?: string };
    readonly kanbanMoveCommand: DomainCommandMetaLike | undefined;
    readonly columns?: ReadonlyArray<string>;
    readonly onSelectDataset: (alias: string) => void;
    readonly onSelectViewMode: (mode: 'table' | 'kanban') => void;
    readonly onOpenRecord: (row: object) => void;
    readonly onMoveCard: (row: Record<string, unknown>, nextStage: string) => Promise<void>;
  }): ReactNode {
    const {
      recordDatasets,
      activeDataset,
      activeViewMode,
      kanbanSupport,
      kanbanMoveCommand,
      columns,
      onSelectDataset,
      onSelectViewMode,
      onOpenRecord,
      onMoveCard,
    } = params;
    const activeEntityMeta = getEntityMeta(activeDataset.entityName);
    const duplicateEntities = new Set(
      recordDatasets.map((d) => d.entityName).filter((name, i, arr) => arr.indexOf(name) !== i)
    );
    const showToolbar = recordDatasets.length > 1 || kanbanSupport.supported;
    return (
      <>
        {showToolbar ? (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            {recordDatasets.length > 1 ? (
              <div className="flex flex-wrap gap-1.5">
                {recordDatasets.map((ds) => {
                  const isActive = ds.alias === activeDataset.alias;
                  const labelBase = getEntityMeta(ds.entityName)?.displayName ?? ds.entityName;
                  const labelText = duplicateEntities.has(ds.entityName)
                    ? `${labelBase} (${ds.alias})`
                    : labelBase;
                  return (
                    <button
                      key={ds.alias}
                      type="button"
                      onClick={() => onSelectDataset(ds.alias)}
                      className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-sm font-medium transition-colors ${
                        isActive
                          ? 'border-slate-900 bg-slate-900 text-white'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <span>{labelText}</span>
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-xs tabular-nums ${
                          isActive ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-600'
                        }`}
                      >
                        {ds.rows.length}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div />
            )}
            {kanbanSupport.supported ? (
              <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5">
                {(['table', 'kanban'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => onSelectViewMode(mode)}
                    className={`rounded-md px-3 py-1 text-xs font-medium capitalize transition-colors ${
                      activeViewMode === mode
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {mode}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        {activeViewMode === 'kanban' &&
        kanbanSupport.supported &&
        isRecordKey(meta, activeDataset.entityName) ? (
          <DomainKanban
            entity={activeDataset.entityName}
            rows={activeDataset.rows}
            stackField={kanbanSupport.stackField}
            onCardClick={onOpenRecord}
            onMove={kanbanMoveCommand && kanbanSupport.stackField ? onMoveCard : undefined}
          />
        ) : isRecordKey(meta, activeDataset.entityName) ? (
          <DomainEntityTable
            entity={activeDataset.entityName}
            rows={activeDataset.rows}
            columns={columns ?? selectSmartTableColumns(activeEntityMeta, activeDataset.rows)}
            onRowClick={onOpenRecord}
          />
        ) : null}
      </>
    );
  }

  function buildWorkspaceShellActions(
    createCommands: ReadonlyArray<DomainCommandMetaLike>,
    relationOptions: Record<string, ReadonlyArray<DomainOptionItem>>,
    onSuccess: (commandName: string) => void,
    headerActions?: ReactNode
  ): ReactNode | undefined {
    if (createCommands.length === 0 && !headerActions) return undefined;
    return (
      <>
        {createCommands.map((cmd) =>
          isRecordKey(commandMeta, cmd.name) ? (
            <DomainCommandDialog
              key={cmd.name}
              command={cmd.name}
              triggerLabel={resolveCreateTriggerLabel(cmd, createCommands, entityMetaMap)}
              relationOptions={relationOptions}
              onSuccess={() => onSuccess(cmd.name)}
            />
          ) : null
        )}
        {headerActions}
      </>
    );
  }

  function renderWorkspaceBodyContent(params: {
    readonly hideShell: boolean;
    readonly hideHeader: boolean;
    readonly shellActions: ReactNode;
    readonly children?: ReactNode;
    readonly kpiCards: ReadonlyArray<ReactNode>;
    readonly moveError: { readonly _tag: string; readonly message: string } | null | undefined;
    readonly vm: ReturnType<typeof buildWorkspacePageViewModel>;
    readonly smartTableColumns: ReadonlyArray<string> | undefined;
    readonly selectedState: {
      readonly entity: string;
      readonly row: Record<string, unknown>;
    } | null;
    readonly onSelectAlias: (alias: string) => void;
    readonly onSelectViewMode: (mode: 'table' | 'kanban' | null) => void;
    readonly onSelectRecord: (
      state: { readonly entity: string; readonly row: Record<string, unknown> } | null
    ) => void;
    readonly onMoveCard: (row: Record<string, unknown>, nextStage: string) => Promise<void>;
    readonly onMutationSuccess: (commandName?: string) => void;
  }): ReactNode {
    const {
      hideShell,
      hideHeader,
      shellActions,
      children,
      kpiCards,
      moveError,
      vm,
      smartTableColumns,
      selectedState,
      onSelectAlias,
      onSelectViewMode,
      onSelectRecord,
      onMoveCard,
      onMutationSuccess,
    } = params;
    const activeDataset = vm.activeDataset;
    const datasetSection = activeDataset ? (
      renderWorkspaceDatasetSection({
        recordDatasets: vm.recordDatasets,
        activeDataset,
        activeViewMode: vm.activeViewMode,
        kanbanSupport: vm.kanbanSupport,
        kanbanMoveCommand: vm.kanbanMoveCommand,
        columns: smartTableColumns,
        onSelectDataset: (alias) => {
          onSelectAlias(alias);
          onSelectViewMode(null);
          onSelectRecord(null);
        },
        onSelectViewMode,
        onOpenRecord: (row) =>
          onSelectRecord({
            entity: activeDataset.entityName,
            row: isRec(row) ? row : copyObjectToRecord(row),
          }),
        onMoveCard,
      })
    ) : !children && kpiCards.length === 0 ? (
      <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
        No workspace queries configured for this page yet.
      </div>
    ) : null;

    return (
      <>
        {hideShell && !hideHeader && shellActions ? (
          <div className="mb-4 flex flex-wrap items-center justify-end gap-2">{shellActions}</div>
        ) : null}
        {children ? <div className="mb-6">{children}</div> : null}
        {kpiCards.length > 0 ? (
          <section className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {kpiCards}
          </section>
        ) : null}
        {moveError ? (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800"
          >
            <strong className="font-semibold">{moveError._tag}:</strong> {moveError.message}
          </div>
        ) : null}
        {datasetSection}
        {selectedState && vm.liveSelectedRow ? (
          <DomainRecordDrawer
            entity={selectedState.entity}
            record={vm.liveSelectedRow}
            actions={vm.drawerActions}
            relationOptions={vm.relationOptions}
            onClose={() => onSelectRecord(null)}
            onMutationSuccess={onMutationSuccess}
          />
        ) : null}
      </>
    );
  }

  function DomainWorkspacePageInner({
    page,
    initialData,
    title,
    subtitle,
    defaultView,
    headerActions,
    accessError,
    hideShell = false,
    hideHeader = false,
    hideTabs = false,
    children,
  }: DomainWorkspacePageProps<TPageName>) {
    const refresh = useNavRefresh();
    const refreshRef = useRef(refresh);
    refreshRef.current = refresh;
    const navPathname = useNavPathname();
    const invalidateCommand = useCommandInvalidator();
    const invalidateRef = useRef(invalidateCommand);
    invalidateRef.current = invalidateCommand;
    const appCtx = useContext(DomainAppContext) ?? useContext(DomainFallbackContext);
    const currentMeta = pageMetaMap[String(page)];
    const pathname = navPathname || currentMeta?.route;
    const [activeAlias, setActiveAlias] = useState<string>('');
    const [viewModeOverride, setViewModeOverride] = useState<'table' | 'kanban' | null>(null);
    const [selectedState, setSelectedState] = useState<{
      readonly entity: string;
      readonly row: Record<string, unknown>;
    } | null>(null);

    const tabs = useMemo(() => buildWorkspaceTabs(pageMetaMap), []);
    const vm = useMemo(
      () =>
        buildWorkspacePageViewModel({
          currentMeta,
          entityMetaMap,
          cmdMetaMap,
          queryMeta,
          dataRecord: copyObjectToRecord(initialData),
          appData: appCtx?.data,
          activeAlias,
          defaultView,
          viewModeOverride,
          selectedState,
        }),
      [
        currentMeta,
        initialData,
        appCtx?.data,
        activeAlias,
        defaultView,
        viewModeOverride,
        selectedState,
      ]
    );
    const refetchAll = appCtx?.refetchAll;
    const handleMutationSuccess = useCallback(
      (commandName?: string) => {
        invalidateRef.current?.(commandName, String(page));
        refreshRef.current?.();
        void refetchAll?.();
      },
      [page, refetchAll]
    );
    const rawMoveName = vm.kanbanMoveCommand?.name ?? Object.keys(cmdMetaMap)[0];
    const resolvedMoveCommandName =
      rawMoveName && isRecordKey(commandMeta, rawMoveName) ? rawMoveName : undefined;
    const handleMoveMutationSuccess = useCallback(
      () => handleMutationSuccess(resolvedMoveCommandName),
      [handleMutationSuccess, resolvedMoveCommandName]
    );
    const kpiCards = useMemo(
      () =>
        accessError
          ? []
          : renderWorkspaceKpiCards(vm.aggDatasets, vm.recordDatasets, entityMetaMap),
      [accessError, vm.aggDatasets, vm.recordDatasets]
    );
    const smartTableColumns = useMemo(
      () =>
        vm.activeDataset
          ? selectSmartTableColumns(
              getEntityMeta(vm.activeDataset.entityName),
              vm.activeDataset.rows
            )
          : undefined,
      [vm.activeDataset]
    );

    if (resolvedMoveCommandName) {
      return (
        <DomainWorkspacePageWithMove
          moveCommandName={resolvedMoveCommandName}
          onMoveSuccess={handleMoveMutationSuccess}
          page={page}
          title={title}
          subtitle={subtitle}
          headerActions={headerActions}
          accessError={accessError}
          hideShell={hideShell}
          hideHeader={hideHeader}
          hideTabs={hideTabs}
          children={children}
          currentMeta={currentMeta}
          pathname={pathname}
          tabs={tabs}
          vm={vm}
          kpiCards={kpiCards}
          smartTableColumns={smartTableColumns}
          selectedState={selectedState}
          onSelectAlias={setActiveAlias}
          onSelectViewMode={setViewModeOverride}
          onSelectRecord={setSelectedState}
          onMutationSuccess={handleMutationSuccess}
        />
      );
    }

    const pageTitle = title ?? currentMeta?.title ?? String(page);
    const pageSubtitle = subtitle ?? currentMeta?.subtitle;
    const activeHref = currentMeta?.route ?? pathname;

    if (accessError) {
      if (hideShell) return renderWorkspaceAccessDenied(accessError);
      return (
        <DomainWorkspaceShell
          title={pageTitle}
          subtitle={pageSubtitle}
          tabs={tabs}
          activeTab={String(page)}
          activeHref={activeHref}
          actions={headerActions}
          hideHeader={hideHeader}
          hideTabs={hideTabs}
        >
          {renderWorkspaceAccessDenied(accessError)}
        </DomainWorkspaceShell>
      );
    }

    const shellActions = buildWorkspaceShellActions(
      vm.createCommands,
      vm.relationOptions,
      handleMutationSuccess,
      headerActions
    );
    const bodyContent = renderWorkspaceBodyContent({
      hideShell,
      hideHeader,
      shellActions,
      children,
      kpiCards,
      moveError: null,
      vm,
      smartTableColumns,
      selectedState,
      onSelectAlias: setActiveAlias,
      onSelectViewMode: setViewModeOverride,
      onSelectRecord: setSelectedState,
      onMoveCard: async () => undefined,
      onMutationSuccess: handleMutationSuccess,
    });

    if (hideShell) return bodyContent;

    return (
      <DomainWorkspaceShell
        title={pageTitle}
        subtitle={pageSubtitle}
        tabs={tabs}
        activeTab={String(page)}
        activeHref={activeHref}
        actions={shellActions}
        hideHeader={hideHeader}
        hideTabs={hideTabs}
      >
        {bodyContent}
      </DomainWorkspaceShell>
    );
  }

  function DomainWorkspacePageWithMove({
    moveCommandName,
    onMoveSuccess,
    page,
    title,
    subtitle,
    headerActions,
    accessError,
    hideShell,
    hideHeader,
    hideTabs,
    children,
    currentMeta,
    pathname,
    tabs,
    vm,
    kpiCards,
    smartTableColumns,
    selectedState,
    onSelectAlias,
    onSelectViewMode,
    onSelectRecord,
    onMutationSuccess,
  }: {
    readonly moveCommandName: TCommandName;
    readonly onMoveSuccess: () => void;
    readonly page: TPageName | (string & NonNullable<unknown>);
    readonly title?: string;
    readonly subtitle?: string;
    readonly headerActions?: ReactNode;
    readonly accessError?: string;
    readonly hideShell: boolean;
    readonly hideHeader: boolean;
    readonly hideTabs: boolean;
    readonly children?: ReactNode;
    readonly currentMeta: DomainPageMetaLike | undefined;
    readonly pathname: string | undefined;
    readonly tabs: ReadonlyArray<DomainWorkspaceTab>;
    readonly vm: ReturnType<typeof buildWorkspacePageViewModel>;
    readonly kpiCards: ReadonlyArray<ReactNode>;
    readonly smartTableColumns: ReadonlyArray<string> | undefined;
    readonly selectedState: {
      readonly entity: string;
      readonly row: Record<string, unknown>;
    } | null;
    readonly onSelectAlias: (alias: string) => void;
    readonly onSelectViewMode: (mode: 'table' | 'kanban' | null) => void;
    readonly onSelectRecord: (
      rec: { readonly entity: string; readonly row: Record<string, unknown> } | null
    ) => void;
    readonly onMutationSuccess: (commandName?: string) => void;
  }) {
    const moveMutation = useCmdHook(moveCommandName, { onSuccess: onMoveSuccess });
    const handleMoveCard = useCallback(
      async (row: Record<string, unknown>, nextStage: string) => {
        if (!vm.kanbanMoveCommand || !vm.kanbanSupport.stackField || !row.id) return;
        await moveMutation.execute(
          buildKanbanMovePayload(vm.kanbanMoveCommand, row, vm.kanbanSupport.stackField, nextStage)
        );
      },
      [moveMutation, vm.kanbanMoveCommand, vm.kanbanSupport.stackField]
    );
    const pageTitle = title ?? currentMeta?.title ?? String(page);
    const pageSubtitle = subtitle ?? currentMeta?.subtitle;
    const activeHref = currentMeta?.route ?? pathname;

    if (accessError) {
      if (hideShell) return renderWorkspaceAccessDenied(accessError);
      return (
        <DomainWorkspaceShell
          title={pageTitle}
          subtitle={pageSubtitle}
          tabs={tabs}
          activeTab={String(page)}
          activeHref={activeHref}
          actions={headerActions}
          hideHeader={hideHeader}
          hideTabs={hideTabs}
        >
          {renderWorkspaceAccessDenied(accessError)}
        </DomainWorkspaceShell>
      );
    }

    const shellActions = buildWorkspaceShellActions(
      vm.createCommands,
      vm.relationOptions,
      onMutationSuccess,
      headerActions
    );
    const bodyContent = renderWorkspaceBodyContent({
      hideShell,
      hideHeader,
      shellActions,
      children,
      kpiCards,
      moveError: moveMutation.error,
      vm,
      smartTableColumns,
      selectedState,
      onSelectAlias,
      onSelectViewMode,
      onSelectRecord,
      onMoveCard: handleMoveCard,
      onMutationSuccess,
    });

    if (hideShell) return bodyContent;

    return (
      <DomainWorkspaceShell
        title={pageTitle}
        subtitle={pageSubtitle}
        tabs={tabs}
        activeTab={String(page)}
        activeHref={activeHref}
        actions={shellActions}
        hideHeader={hideHeader}
        hideTabs={hideTabs}
      >
        {bodyContent}
      </DomainWorkspaceShell>
    );
  }

  function DomainWorkspaceLocalProvider({
    page,
    initialData,
    children,
  }: {
    readonly page: TPageName | (string & NonNullable<unknown>);
    readonly initialData: object;
    readonly children: ReactNode;
  }) {
    const localSnapshot = useMemo(
      () => buildLocalWorkspaceSnapshot(initialData, pageMetaMap[String(page)]),
      [initialData, page]
    );
    const inner = (
      <DomainFallbackStaticProvider initialSnapshot={localSnapshot}>
        {children}
      </DomainFallbackStaticProvider>
    );
    return QueryProvider ? <QueryProvider>{inner}</QueryProvider> : inner;
  }

  function DomainWorkspacePage(props: DomainWorkspacePageProps<TPageName>) {
    const existingCtx = useContext(DomainAppContext) ?? useContext(DomainFallbackContext);
    if (existingCtx) {
      return <DomainWorkspacePageInner {...props} />;
    }
    return (
      <DomainWorkspaceLocalProvider page={props.page} initialData={props.initialData}>
        <DomainWorkspacePageInner {...props} />
      </DomainWorkspaceLocalProvider>
    );
  }

  return {
    DomainAppProvider,
    useDomainAppSnapshot,
    DomainFieldValue,
    DomainMetricCard,
    DomainWorkspaceShell,
    DomainWorkspacePage,
    DomainEntityTable,
    DomainKanban,
    DomainCommandForm,
    DomainCommandDialog,
  };
}
