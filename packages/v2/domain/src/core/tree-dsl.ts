import type * as Brand from 'effect/Brand';
import * as Schema from 'effect/Schema';
import type { EntityDef, RoutineDef, WorkflowDef } from './dsl';
import { DomainCompileError } from './errors';
import type { CompiledFolderIR, DashboardDef, FolderDef } from './platform-assets-dsl';
import type { ExtendedWorkflowDef } from './workflow-dsl';

// ---------------------------------------------------------------------------
// 1. Tree Node Kinds & Branded TreeNodeId
// ---------------------------------------------------------------------------

export type BuiltInTreeNodeKind =
  | 'folder'
  | 'entity'
  | 'workflow'
  | 'routine'
  | 'dashboard'
  | 'app'
  | 'artifact';

export type TreeNodeKind = BuiltInTreeNodeKind | (string & Record<never, never>);

export type TreeNodeId<Path extends string = string> = string &
  Brand.Brand<'TreeNodeId'> & {
    readonly __treePath?: Path;
  };

export const TreeNodeIdSchema = Schema.String.pipe(Schema.brand('TreeNodeId'));
export type TreeNodeIdSchema = typeof TreeNodeIdSchema;

function attachTreeNodePath<Path extends string>(
  id: string & Brand.Brand<'TreeNodeId'>
): TreeNodeId<Path>;
function attachTreeNodePath(id: string & Brand.Brand<'TreeNodeId'>): string {
  return id;
}

export function makeTreeNodeId<Path extends string = string>(value: string): TreeNodeId<Path> {
  const branded = Schema.decodeUnknownSync(TreeNodeIdSchema)(value);
  return attachTreeNodePath<Path>(branded);
}

// ---------------------------------------------------------------------------
// 2. Extensible Artifact DSL
// ---------------------------------------------------------------------------

export type ArtifactKind = 'markdown' | 'json' | 'text' | 'file' | (string & Record<never, never>);

export type ArtifactSpec<Kind extends ArtifactKind = ArtifactKind> = {
  readonly kind?: Kind;
  readonly title?: string;
  readonly content?: string;
  readonly sourcePath?: string;
  readonly description?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly metadata?: Readonly<Record<string, unknown>>;
};

export type CompiledArtifactIR = {
  readonly name: string;
  readonly kind: ArtifactKind;
  readonly title?: string;
  readonly content?: string;
  readonly sourcePath?: string;
  readonly description?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly metadata?: Readonly<Record<string, unknown>>;
};

export type ArtifactDef<Name extends string = string, Kind extends ArtifactKind = ArtifactKind> = {
  readonly _kind: 'Artifact';
  readonly name: Name;
  readonly kind: Kind;
  readonly treeNodeKind: 'artifact';
  readonly resourceType: 'artifact';
  readonly title?: string;
  readonly content?: string;
  readonly sourcePath?: string;
  readonly description?: string;
  readonly tags?: ReadonlyArray<string>;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly toIR: () => CompiledArtifactIR;
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isArtifactDef(value: unknown): value is ArtifactDef {
  return (
    isObjectRecord(value) &&
    value._kind === 'Artifact' &&
    typeof value.name === 'string' &&
    typeof value.toIR === 'function'
  );
}

function buildArtifactDef<Name extends string, Kind extends ArtifactKind>(
  name: Name,
  spec: ArtifactSpec<Kind>
): ArtifactDef<Name, Kind>;
function buildArtifactDef(name: string, spec: ArtifactSpec): ArtifactDef {
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new DomainCompileError([
      {
        code: 'INVALID_ARTIFACT_NAME',
        path: 'Artifact.define',
        message: 'Artifact.define requires a non-empty name',
      },
    ]);
  }
  const kind: ArtifactKind =
    spec.kind ?? (spec.content !== undefined && spec.sourcePath === undefined ? 'text' : 'file');
  const tags = spec.tags ? [...spec.tags] : undefined;
  const metadata = spec.metadata ? { ...spec.metadata } : undefined;

  const toIR = (): CompiledArtifactIR => ({
    name: trimmedName,
    kind,
    ...(spec.title !== undefined ? { title: spec.title } : {}),
    ...(spec.content !== undefined ? { content: spec.content } : {}),
    ...(spec.sourcePath !== undefined ? { sourcePath: spec.sourcePath } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(tags !== undefined ? { tags: [...tags] } : {}),
    ...(metadata !== undefined ? { metadata: { ...metadata } } : {}),
  });

  return {
    _kind: 'Artifact',
    name: trimmedName,
    kind,
    treeNodeKind: 'artifact',
    resourceType: 'artifact',
    ...(spec.title !== undefined ? { title: spec.title } : {}),
    ...(spec.content !== undefined ? { content: spec.content } : {}),
    ...(spec.sourcePath !== undefined ? { sourcePath: spec.sourcePath } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    toIR,
  };
}

export const Artifact = {
  define<Name extends string, Kind extends ArtifactKind = ArtifactKind>(
    name: Name,
    spec: ArtifactSpec<Kind> = {}
  ): ArtifactDef<Name, Kind> {
    return buildArtifactDef<Name, Kind>(name, spec);
  },

  markdown<Name extends string>(
    name: Name,
    spec: Omit<ArtifactSpec<'markdown'>, 'kind'> = {}
  ): ArtifactDef<Name, 'markdown'> {
    return buildArtifactDef<Name, 'markdown'>(name, { ...spec, kind: 'markdown' });
  },
} as const;

// ---------------------------------------------------------------------------
// 3. Extensible Tree Mountable Resources & TreeNodeRef
// ---------------------------------------------------------------------------

export type CustomTreeMountableResource<
  Kind extends TreeNodeKind = TreeNodeKind,
  Name extends string = string,
> = {
  readonly _kind: string;
  readonly name: Name;
  readonly treeNodeKind: Kind;
  readonly resourceType?: string;
};

export type TreeMountableResource =
  | EntityDef
  | WorkflowDef
  | ExtendedWorkflowDef
  | RoutineDef
  | DashboardDef
  | ArtifactDef
  | FolderDef
  | 'app'
  | CustomTreeMountableResource;

export type TreeNodeMetaOptions = {
  readonly label?: string;
  readonly icon?: string;
  readonly description?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
};

export type CompiledTreeNodeIR = {
  readonly key: string;
  readonly path: string;
  readonly nodeKind: TreeNodeKind;
  readonly resourceType: string;
  readonly label: string;
  readonly targetName?: string;
  readonly icon?: string;
  readonly description?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly children?: ReadonlyArray<CompiledTreeNodeIR>;
};

export type CompiledTreeIR = {
  readonly name: string;
  readonly description?: string;
  readonly nodes: ReadonlyArray<CompiledTreeNodeIR>;
};

export type TreeNodeRef<
  Kind extends TreeNodeKind = TreeNodeKind,
  Target = unknown,
  Path extends string = string,
> = {
  readonly _kind: 'TreeNodeRef';
  readonly treeName: string;
  readonly key: string;
  readonly path: Path;
  readonly nodeKind: Kind;
  readonly resourceType: string;
  readonly label: string;
  readonly targetName?: string;
  readonly target: Target;
  readonly icon?: string;
  readonly description?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly children?: Readonly<Record<string, AnyTreeNodeRef>>;
  readonly toIR: () => CompiledTreeNodeIR;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTreeNodeRef = TreeNodeRef<TreeNodeKind, any, string>;

export type TreeFolderDraft<
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Children extends Record<string, TreeEntryInput> = Record<string, any>,
> = {
  readonly _kind: 'TreeFolderDraft';
  readonly label: string;
  readonly icon?: string;
  readonly description?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly children: Children;
};

export type TreeLeafDraft<Kind extends TreeNodeKind = TreeNodeKind, Target = unknown> = {
  readonly _kind: 'TreeLeafDraft';
  readonly nodeKind: Kind;
  readonly resourceType: string;
  readonly label: string;
  readonly targetName?: string;
  readonly target: Target;
  readonly icon?: string;
  readonly description?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TreeEntryDraft = TreeFolderDraft<any> | TreeLeafDraft<any, any>;

export type TreeEntryInput = TreeEntryDraft | TreeMountableResource;

export type InferTreeNodeKind<T> = T extends 'app'
  ? 'app'
  : T extends { readonly treeNodeKind: infer K extends TreeNodeKind }
    ? K
    : T extends { readonly _kind: 'Entity' }
      ? 'entity'
      : T extends { readonly _kind: 'Workflow' }
        ? 'workflow'
        : T extends { readonly _kind: 'Routine' }
          ? 'routine'
          : T extends { readonly _kind: 'Dashboard' }
            ? 'dashboard'
            : T extends { readonly _kind: 'Artifact' }
              ? 'artifact'
              : T extends { readonly _kind: 'Folder' }
                ? 'folder'
                : TreeNodeKind;

type NextDepth<D extends ReadonlyArray<unknown>> = readonly [...D, unknown];

type JoinTreePath<Prefix extends string, Key extends string> = Prefix extends ''
  ? Key
  : `${Prefix}/${Key}`;

export type BoundTreeNode<
  Entry,
  Path extends string,
  Depth extends ReadonlyArray<unknown> = [],
> = Depth['length'] extends 8
  ? AnyTreeNodeRef
  : Entry extends TreeFolderDraft<infer Children>
    ? TreeNodeRef<'folder', CompiledTreeNodeIR, Path> &
        ([string] extends [keyof Children & string]
          ? Readonly<Record<string, AnyTreeNodeRef>>
          : {
              readonly [K in keyof Children & string]: BoundTreeNode<
                Children[K],
                JoinTreePath<Path, K>,
                NextDepth<Depth>
              >;
            })
    : Entry extends TreeLeafDraft<infer Kind, infer Target>
      ? TreeNodeRef<Kind, Target, Path>
      : Entry extends TreeMountableResource
        ? TreeNodeRef<InferTreeNodeKind<Entry>, Entry, Path>
        : AnyTreeNodeRef;

export type BoundTreeNodes<
  Entries extends Record<string, TreeEntryInput>,
  Prefix extends string = '',
  Depth extends ReadonlyArray<unknown> = [],
> = [string] extends [keyof Entries & string]
  ? Readonly<Record<string, AnyTreeNodeRef>>
  : {
      readonly [K in keyof Entries & string]: BoundTreeNode<
        Entries[K],
        JoinTreePath<Prefix, K>,
        Depth
      >;
    };

export type TreeBuilder = {
  folder<Children extends Record<string, TreeEntryInput>>(
    label: string,
    children: Children
  ): TreeFolderDraft<Children>;
  folder<Children extends Record<string, TreeEntryInput>>(
    label: string,
    opts: TreeNodeMetaOptions,
    children: Children
  ): TreeFolderDraft<Children>;
  node<T extends TreeMountableResource>(
    target: T,
    opts?: TreeNodeMetaOptions
  ): TreeLeafDraft<InferTreeNodeKind<T>, T>;
  app(name?: string, opts?: TreeNodeMetaOptions): TreeLeafDraft<'app', 'app'>;
  app(opts: TreeNodeMetaOptions): TreeLeafDraft<'app', 'app'>;
  custom<Kind extends TreeNodeKind, Name extends string = string>(
    nodeKind: Kind,
    name: Name,
    opts?: TreeNodeMetaOptions & {
      readonly resourceType?: string;
      readonly target?: unknown;
    }
  ): TreeLeafDraft<Kind, CustomTreeMountableResource<Kind, Name>>;
};

export type TreeOptions = {
  readonly description?: string;
};

export type TreeDef<
  Name extends string = string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Entries extends Record<string, TreeEntryInput> = Record<string, any>,
> = {
  readonly _kind: 'Tree';
  readonly name: Name;
  readonly description?: string;
  readonly nodes: BoundTreeNodes<Entries>;
  readonly roots: ReadonlyArray<AnyTreeNodeRef>;
  readonly byPath: Readonly<Record<string, AnyTreeNodeRef>>;
  readonly resolve: (path: string) => AnyTreeNodeRef | undefined;
  readonly toIR: () => CompiledTreeIR;
  readonly toFoldersIR: () => ReadonlyArray<CompiledFolderIR>;
};

// ---------------------------------------------------------------------------
// 4. Tree Type Guards & Traversal Helpers
// ---------------------------------------------------------------------------

export function isTreeNodeRef(value: unknown): value is AnyTreeNodeRef {
  return (
    isObjectRecord(value) &&
    value._kind === 'TreeNodeRef' &&
    typeof value.path === 'string' &&
    typeof value.nodeKind === 'string'
  );
}

export function isTreeDef(value: unknown): value is TreeDef {
  return (
    isObjectRecord(value) &&
    value._kind === 'Tree' &&
    typeof value.name === 'string' &&
    Array.isArray(value.roots) &&
    typeof value.toIR === 'function'
  );
}

export function collectTreeSubtreeNodes(
  nodeOrTree: AnyTreeNodeRef | TreeDef,
  opts?: { readonly includeRoot?: boolean }
): ReadonlyArray<AnyTreeNodeRef> {
  const includeRoot = opts?.includeRoot ?? true;
  const out: AnyTreeNodeRef[] = [];

  const visit = (node: AnyTreeNodeRef, includeCurrent: boolean): void => {
    if (includeCurrent) {
      out.push(node);
    }
    if (node.children) {
      for (const child of Object.values(node.children)) {
        visit(child, true);
      }
    }
  };

  if (isTreeDef(nodeOrTree)) {
    for (const root of nodeOrTree.roots) {
      visit(root, includeRoot);
    }
  } else {
    visit(nodeOrTree, includeRoot);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 5. Tree Builder & Materialization
// ---------------------------------------------------------------------------

const RESERVED_TREE_NODE_PROPS = new Set([
  '_kind',
  'treeName',
  'key',
  'path',
  'nodeKind',
  'resourceType',
  'label',
  'targetName',
  'target',
  'icon',
  'description',
  'metadata',
  'children',
  'toIR',
]);

function isTreeFolderDraft(value: unknown): value is TreeFolderDraft {
  return isObjectRecord(value) && value._kind === 'TreeFolderDraft';
}

function isTreeLeafDraft(value: unknown): value is TreeLeafDraft {
  return isObjectRecord(value) && value._kind === 'TreeLeafDraft';
}

function isFolderDefLike(value: unknown): value is FolderDef {
  return (
    isObjectRecord(value) &&
    value._kind === 'Folder' &&
    typeof value.name === 'string' &&
    Array.isArray(value.items)
  );
}

function isTreeNodeMetaOptions(value: unknown): value is TreeNodeMetaOptions {
  if (!isObjectRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== 'label' && key !== 'icon' && key !== 'description' && key !== 'metadata') {
      return false;
    }
  }
  return true;
}

function describeMountableTarget(target: TreeMountableResource): {
  readonly nodeKind: TreeNodeKind;
  readonly resourceType: string;
  readonly label: string;
  readonly targetName?: string;
  readonly icon?: string;
  readonly description?: string;
} {
  if (target === 'app') {
    return { nodeKind: 'app', resourceType: 'app', label: 'App' };
  }
  if ('treeNodeKind' in target && typeof target.treeNodeKind === 'string') {
    const extraLabel =
      'title' in target && typeof target.title === 'string' ? target.title : target.name;
    const extraDescription =
      'description' in target && typeof target.description === 'string'
        ? target.description
        : undefined;
    return {
      nodeKind: target.treeNodeKind,
      resourceType: target.resourceType ?? target.treeNodeKind,
      label: extraLabel,
      targetName: target.name,
      ...(extraDescription !== undefined ? { description: extraDescription } : {}),
    };
  }
  switch (target._kind) {
    case 'Entity': {
      const displayName =
        'options' in target &&
        isObjectRecord(target.options) &&
        typeof target.options.displayName === 'string'
          ? target.options.displayName
          : undefined;
      return {
        nodeKind: 'entity',
        resourceType: 'table',
        label: displayName ?? target.name,
        targetName: target.name,
      };
    }
    case 'Workflow':
      return {
        nodeKind: 'workflow',
        resourceType: 'workflow',
        label: target.name,
        targetName: target.name,
      };
    case 'Routine':
      return {
        nodeKind: 'routine',
        resourceType: 'routine',
        label: target.name,
        targetName: target.name,
      };
    case 'Dashboard':
      return {
        nodeKind: 'dashboard',
        resourceType: 'dashboard',
        label: target.name,
        targetName: target.name,
        ...('description' in target && typeof target.description === 'string'
          ? { description: target.description }
          : {}),
      };
    case 'Folder':
      return {
        nodeKind: 'folder',
        resourceType: 'folder',
        label: target.name,
        targetName: target.name,
        ...('icon' in target && typeof target.icon === 'string' ? { icon: target.icon } : {}),
        ...('description' in target && typeof target.description === 'string'
          ? { description: target.description }
          : {}),
      };
  }
}

function makeFolderDraft<Children extends Record<string, TreeEntryInput>>(
  label: string,
  children: Children
): TreeFolderDraft<Children>;
function makeFolderDraft<Children extends Record<string, TreeEntryInput>>(
  label: string,
  opts: TreeNodeMetaOptions,
  children: Children
): TreeFolderDraft<Children>;
function makeFolderDraft(
  label: string,
  optsOrChildren: TreeNodeMetaOptions | Record<string, TreeEntryInput>,
  maybeChildren?: Record<string, TreeEntryInput>
): TreeFolderDraft {
  const trimmedLabel = label.trim();
  if (!trimmedLabel) {
    throw new DomainCompileError([
      {
        code: 'INVALID_TREE_FOLDER_LABEL',
        path: 'Tree.folder',
        message: 'Tree folder requires a non-empty label',
      },
    ]);
  }
  const hasOpts = maybeChildren !== undefined && isTreeNodeMetaOptions(optsOrChildren);
  const opts = hasOpts ? optsOrChildren : undefined;
  const children = maybeChildren !== undefined ? maybeChildren : optsOrChildren;
  return {
    _kind: 'TreeFolderDraft',
    label: trimmedLabel,
    ...(opts?.icon !== undefined ? { icon: opts.icon } : {}),
    ...(opts?.description !== undefined ? { description: opts.description } : {}),
    ...(opts?.metadata !== undefined ? { metadata: { ...opts.metadata } } : {}),
    children,
  };
}

function makeNodeDraft<T extends TreeMountableResource>(
  target: T,
  opts?: TreeNodeMetaOptions
): TreeLeafDraft<InferTreeNodeKind<T>, T>;
function makeNodeDraft(target: TreeMountableResource, opts?: TreeNodeMetaOptions): TreeLeafDraft {
  const desc = describeMountableTarget(target);
  const label = opts?.label ?? desc.label;
  const icon = opts?.icon ?? desc.icon;
  const description = opts?.description ?? desc.description;
  const metadata = opts?.metadata ? { ...opts.metadata } : undefined;
  return {
    _kind: 'TreeLeafDraft',
    nodeKind: desc.nodeKind,
    resourceType: desc.resourceType,
    label,
    ...(desc.targetName !== undefined ? { targetName: desc.targetName } : {}),
    target,
    ...(icon !== undefined ? { icon } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
  };
}

function makeAppDraft(name?: string, opts?: TreeNodeMetaOptions): TreeLeafDraft<'app', 'app'>;
function makeAppDraft(opts: TreeNodeMetaOptions): TreeLeafDraft<'app', 'app'>;
function makeAppDraft(
  nameOrOpts?: string | TreeNodeMetaOptions,
  maybeOpts?: TreeNodeMetaOptions
): TreeLeafDraft<'app', 'app'> {
  const isName = typeof nameOrOpts === 'string';
  const targetName = isName ? nameOrOpts.trim() || undefined : undefined;
  const opts = isName ? maybeOpts : nameOrOpts;
  return {
    _kind: 'TreeLeafDraft',
    nodeKind: 'app',
    resourceType: 'app',
    label: opts?.label ?? targetName ?? 'App',
    ...(targetName !== undefined ? { targetName } : {}),
    target: 'app',
    ...(opts?.icon !== undefined ? { icon: opts.icon } : {}),
    ...(opts?.description !== undefined ? { description: opts.description } : {}),
    ...(opts?.metadata !== undefined ? { metadata: { ...opts.metadata } } : {}),
  };
}

function makeCustomDraft<Kind extends TreeNodeKind, Name extends string = string>(
  nodeKind: Kind,
  name: Name,
  opts?: TreeNodeMetaOptions & { readonly resourceType?: string; readonly target?: unknown }
): TreeLeafDraft<Kind, CustomTreeMountableResource<Kind, Name>>;
function makeCustomDraft(
  nodeKind: TreeNodeKind,
  name: string,
  opts?: TreeNodeMetaOptions & { readonly resourceType?: string; readonly target?: unknown }
): TreeLeafDraft {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new DomainCompileError([
      {
        code: 'INVALID_TREE_CUSTOM_NODE',
        path: 'Tree.custom',
        message: 'Tree.custom requires a non-empty name',
      },
    ]);
  }
  const resourceType = opts?.resourceType ?? nodeKind;
  const target = opts?.target ?? {
    _kind: 'CustomTreeResource',
    name: trimmed,
    treeNodeKind: nodeKind,
    resourceType,
  };
  return {
    _kind: 'TreeLeafDraft',
    nodeKind,
    resourceType,
    label: opts?.label ?? trimmed,
    targetName: trimmed,
    target,
    ...(opts?.icon !== undefined ? { icon: opts.icon } : {}),
    ...(opts?.description !== undefined ? { description: opts.description } : {}),
    ...(opts?.metadata !== undefined ? { metadata: { ...opts.metadata } } : {}),
  };
}

const treeBuilderImpl: TreeBuilder = {
  folder: makeFolderDraft,
  node: makeNodeDraft,
  app: makeAppDraft,
  custom: makeCustomDraft,
};

function convertCompiledFolderToChildren(folder: CompiledFolderIR): Record<string, TreeEntryDraft> {
  const children: Record<string, TreeEntryDraft> = {};
  const seenKeys = new Set<string>();
  const allocKey = (raw: string): string => {
    const base = raw.trim() || 'item';
    if (!seenKeys.has(base)) {
      seenKeys.add(base);
      return base;
    }
    let idx = 2;
    while (seenKeys.has(`${base}_${idx}`)) idx += 1;
    const unique = `${base}_${idx}`;
    seenKeys.add(unique);
    return unique;
  };
  for (const item of folder.items) {
    if (item.kind === 'folder') {
      const k = allocKey(item.folder.name);
      children[k] = {
        _kind: 'TreeFolderDraft',
        label: item.folder.name,
        ...(item.folder.icon !== undefined ? { icon: item.folder.icon } : {}),
        ...(item.folder.description !== undefined ? { description: item.folder.description } : {}),
        children: convertCompiledFolderToChildren(item.folder),
      };
    } else {
      const k = allocKey(item.name);
      children[k] = {
        _kind: 'TreeLeafDraft',
        nodeKind: item.kind,
        resourceType: item.kind === 'entity' ? 'table' : item.kind,
        label: item.name,
        targetName: item.name,
        target:
          item.kind === 'app'
            ? 'app'
            : { _kind: 'FolderItemRef', name: item.name, treeNodeKind: item.kind },
      };
    }
  }
  return children;
}

function isMountableResourceValue(entry: TreeEntryInput): entry is TreeMountableResource {
  return !isTreeFolderDraft(entry) && !isTreeLeafDraft(entry);
}

function normalizeEntryInput(entry: TreeEntryInput): TreeEntryDraft {
  if (!isMountableResourceValue(entry)) {
    return entry;
  }
  return makeNodeDraft(entry);
}

function buildTreeNodeIR(node: {
  readonly key: string;
  readonly path: string;
  readonly nodeKind: TreeNodeKind;
  readonly resourceType: string;
  readonly label: string;
  readonly targetName?: string;
  readonly icon?: string;
  readonly description?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly childrenList: ReadonlyArray<AnyTreeNodeRef>;
}): CompiledTreeNodeIR {
  return {
    key: node.key,
    path: node.path,
    nodeKind: node.nodeKind,
    resourceType: node.resourceType,
    label: node.label,
    ...(node.targetName !== undefined ? { targetName: node.targetName } : {}),
    ...(node.icon !== undefined ? { icon: node.icon } : {}),
    ...(node.description !== undefined ? { description: node.description } : {}),
    ...(node.metadata !== undefined ? { metadata: { ...node.metadata } } : {}),
    ...(node.childrenList.length > 0 ? { children: node.childrenList.map((c) => c.toIR()) } : {}),
  };
}

function makeFolderNodeRef(
  base: TreeNodeRef<'folder', CompiledTreeNodeIR, string>,
  childMap: Readonly<Record<string, AnyTreeNodeRef>>
): AnyTreeNodeRef {
  const extra: Record<string, AnyTreeNodeRef> = {};
  for (const [childKey, childNode] of Object.entries(childMap)) {
    if (!RESERVED_TREE_NODE_PROPS.has(childKey)) {
      extra[childKey] = childNode;
    }
  }
  return Object.assign({}, base, extra);
}

function bindTreeNodesType<Entries extends Record<string, TreeEntryInput>>(
  map: Record<string, AnyTreeNodeRef>
): BoundTreeNodes<Entries>;
function bindTreeNodesType(map: Record<string, AnyTreeNodeRef>): Record<string, AnyTreeNodeRef> {
  return map;
}

function materializeTreeEntries(params: {
  readonly treeName: string;
  readonly entries: Record<string, TreeEntryInput>;
  readonly prefix: string;
  readonly byPath: Record<string, AnyTreeNodeRef>;
}): {
  readonly map: Record<string, AnyTreeNodeRef>;
  readonly list: AnyTreeNodeRef[];
} {
  const { treeName, entries, prefix, byPath } = params;
  const map: Record<string, AnyTreeNodeRef> = {};
  const list: AnyTreeNodeRef[] = [];

  for (const [key, rawEntry] of Object.entries(entries)) {
    const path = prefix ? `${prefix}/${key}` : key;
    const draft = normalizeEntryInput(rawEntry);

    if (draft._kind === 'TreeFolderDraft' || draft.nodeKind === 'folder') {
      const childInputs: Record<string, TreeEntryInput> =
        draft._kind === 'TreeFolderDraft'
          ? draft.children
          : isFolderDefLike(draft.target)
            ? convertCompiledFolderToChildren(draft.target.toIR())
            : {};

      const materializedChildren = materializeTreeEntries({
        treeName,
        entries: childInputs,
        prefix: path,
        byPath,
      });

      const targetName =
        draft._kind === 'TreeFolderDraft' ? draft.label : (draft.targetName ?? draft.label);

      const nodeIR = buildTreeNodeIR({
        key,
        path,
        nodeKind: 'folder',
        resourceType: 'folder',
        label: draft.label,
        targetName,
        icon: draft.icon,
        description: draft.description,
        metadata: draft.metadata,
        childrenList: materializedChildren.list,
      });

      const baseFolderRef: TreeNodeRef<'folder', CompiledTreeNodeIR, string> = {
        _kind: 'TreeNodeRef',
        treeName,
        key,
        path,
        nodeKind: 'folder',
        resourceType: 'folder',
        label: draft.label,
        targetName,
        target: nodeIR,
        ...(draft.icon !== undefined ? { icon: draft.icon } : {}),
        ...(draft.description !== undefined ? { description: draft.description } : {}),
        ...(draft.metadata !== undefined ? { metadata: draft.metadata } : {}),
        children: materializedChildren.map,
        toIR: (): CompiledTreeNodeIR => nodeIR,
      };

      const ref = makeFolderNodeRef(baseFolderRef, materializedChildren.map);
      byPath[path] = ref;
      map[key] = ref;
      list.push(ref);
      continue;
    }

    const leafIR = buildTreeNodeIR({
      key,
      path,
      nodeKind: draft.nodeKind,
      resourceType: draft.resourceType,
      label: draft.label,
      targetName: draft.targetName,
      icon: draft.icon,
      description: draft.description,
      metadata: draft.metadata,
      childrenList: [],
    });

    const leafRef: AnyTreeNodeRef = {
      _kind: 'TreeNodeRef',
      treeName,
      key,
      path,
      nodeKind: draft.nodeKind,
      resourceType: draft.resourceType,
      label: draft.label,
      ...(draft.targetName !== undefined ? { targetName: draft.targetName } : {}),
      target: draft.target,
      ...(draft.icon !== undefined ? { icon: draft.icon } : {}),
      ...(draft.description !== undefined ? { description: draft.description } : {}),
      ...(draft.metadata !== undefined ? { metadata: draft.metadata } : {}),
      toIR: () => leafIR,
    };

    byPath[path] = leafRef;
    map[key] = leafRef;
    list.push(leafRef);
  }

  return { map, list };
}

function toCompiledFolderItem(
  node: CompiledTreeNodeIR
): CompiledFolderIR['items'][number] | undefined {
  const name = node.targetName ?? node.label;
  switch (node.nodeKind) {
    case 'folder':
      return { kind: 'folder', folder: toCompiledFolderIRFromTreeNode(node) };
    case 'entity':
      return { kind: 'entity', name };
    case 'workflow':
      return { kind: 'workflow', name };
    case 'routine':
      return { kind: 'routine', name };
    case 'dashboard':
      return { kind: 'dashboard', name };
    case 'app':
      return { kind: 'app', name };
    default:
      return undefined;
  }
}

function toCompiledFolderIRFromTreeNode(node: CompiledTreeNodeIR): CompiledFolderIR {
  const items = (node.children ?? [])
    .map(toCompiledFolderItem)
    .filter((item): item is CompiledFolderIR['items'][number] => item !== undefined);
  return {
    name: node.label,
    ...(node.icon !== undefined ? { icon: node.icon } : {}),
    ...(node.description !== undefined ? { description: node.description } : {}),
    items,
  };
}

function buildTreeDef<Name extends string, Entries extends Record<string, TreeEntryInput>>(
  name: Name,
  builderOrEntries: Entries | ((t: TreeBuilder) => Entries),
  opts?: TreeOptions
): TreeDef<Name, Entries>;
function buildTreeDef(
  name: string,
  builderOrEntries:
    | Record<string, TreeEntryInput>
    | ((t: TreeBuilder) => Record<string, TreeEntryInput>),
  opts?: TreeOptions
): TreeDef {
  const trimmedName = name.trim();
  if (!trimmedName) {
    throw new DomainCompileError([
      {
        code: 'INVALID_TREE_NAME',
        path: 'Tree.define',
        message: 'Tree.define requires a non-empty name',
      },
    ]);
  }
  const entries =
    typeof builderOrEntries === 'function' ? builderOrEntries(treeBuilderImpl) : builderOrEntries;
  const byPath: Record<string, AnyTreeNodeRef> = {};
  const materialized = materializeTreeEntries({
    treeName: trimmedName,
    entries,
    prefix: '',
    byPath,
  });

  const toIR = (): CompiledTreeIR => ({
    name: trimmedName,
    ...(opts?.description !== undefined ? { description: opts.description } : {}),
    nodes: materialized.list.map((root) => root.toIR()),
  });

  const toFoldersIR = (): ReadonlyArray<CompiledFolderIR> =>
    materialized.list
      .filter((root) => root.nodeKind === 'folder')
      .map((root) => toCompiledFolderIRFromTreeNode(root.toIR()));

  return {
    _kind: 'Tree',
    name: trimmedName,
    ...(opts?.description !== undefined ? { description: opts.description } : {}),
    nodes: bindTreeNodesType(materialized.map),
    roots: materialized.list,
    byPath,
    resolve(path: string): AnyTreeNodeRef | undefined {
      const direct = byPath[path];
      if (direct) return direct;
      const normalized = path.replace(/^\/+|\/+$/g, '');
      return byPath[normalized];
    },
    toIR,
    toFoldersIR,
  };
}

export const Tree = {
  folder: treeBuilderImpl.folder,
  node: treeBuilderImpl.node,
  app: treeBuilderImpl.app,
  custom: treeBuilderImpl.custom,

  define<Name extends string, Entries extends Record<string, TreeEntryInput>>(
    name: Name,
    builderOrEntries: Entries | ((t: TreeBuilder) => Entries),
    opts?: TreeOptions
  ): TreeDef<Name, Entries> {
    return buildTreeDef<Name, Entries>(name, builderOrEntries, opts);
  },
} as const;
