import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  Artifact,
  Authority,
  Dashboard,
  DomainCompileError,
  Entity,
  Event,
  ExtendedAuthority,
  Folder,
  Model,
  Module,
  Routine,
  Tree,
  TreeNodeIdSchema,
  Workflow,
  assembleModel,
  collectTreeSubtreeNodes,
  compileDomainSync,
  isArtifactDef,
  isTreeDef,
  isTreeNodeRef,
  type TreeNodeId,
} from './core';
import * as CoreDsl from './core/dsl';
import { emitDomainHandoff } from './adapters/app-contract';
import { emitAuthorityPlan, emitExtendedAuthorityPlan } from './adapters/authority';
import {
  compileFolderTreePlan,
  compileTreePlan,
  type PlatformAssetBindings,
} from './adapters/platform-assets';
import { generateTargetArtifacts } from './adapters/target';

function createSampleDomain() {
  const Batch = Entity('Batch', {
    code: Schema.NonEmptyString,
    status: Schema.Literals(['Draft', 'Active', 'Closed']),
    quantity: Schema.Number,
  });

  const Shipment = Entity('Shipment', {
    trackingNo: Schema.NonEmptyString,
    carrier: Schema.String,
  });

  const BatchCreated = Event.recordCreated('BatchCreated', Batch);
  const NotifyBatch = Workflow.on('NotifyBatch', BatchCreated, [
    Workflow.sendEmail({ to: 'ops@example.com', subject: 'Batch Created' }),
  ]);

  const NightlySweep = Routine.schedule('NightlySweep', {
    cron: '0 2 * * *',
    goal: 'Check delayed shipments',
    reads: [],
  });

  const OpsDashboard = Dashboard.define('OpsOverview', {
    widgets: [
      Dashboard.metric('TotalBatches', {
        entity: Batch,
        metric: { func: 'count', alias: 'batchCount' },
      }),
    ],
  });

  const OpsRunbook = Artifact.markdown('OpsRunbook', {
    title: 'Operations Runbook',
    content: '# Ops\nInspect active batches every morning.',
    sourcePath: 'docs/ops-runbook.md',
    description: 'SOP for ops team',
    tags: ['ops', 'sop'],
    metadata: { owner: 'ops-lead' },
  });

  const SchemaDoc = Artifact.define('SchemaSpec', {
    kind: 'json',
    content: '{"version":1}',
    description: 'Machine-readable tree metadata',
  });

  const CustomBoard = {
    _kind: 'CustomBoard',
    name: 'ReleaseBoard',
    treeNodeKind: 'board' as const,
    resourceType: 'board',
  };

  const WorkspaceTree = Tree.define(
    'Workspace',
    (t) => ({
      portal: t.app('OpsPortal', { icon: 'app' }),
      ops: t.folder(
        'Operations',
        { icon: 'briefcase', description: 'Core operations' },
        {
          batches: t.node(Batch),
          notify: t.node(NotifyBatch),
          reports: t.folder('Reports', {
            overview: t.node(OpsDashboard),
            sweep: t.node(NightlySweep),
            runbook: t.node(OpsRunbook),
          }),
        }
      ),
      logistics: t.folder('Logistics', {
        shipments: t.node(Shipment),
        board: t.node(CustomBoard),
      }),
      spec: t.node(SchemaDoc),
    }),
    { description: 'Primary workspace tree' }
  );

  return {
    Batch,
    Shipment,
    BatchCreated,
    NotifyBatch,
    NightlySweep,
    OpsDashboard,
    OpsRunbook,
    SchemaDoc,
    CustomBoard,
    WorkspaceTree,
  };
}

describe('Teable.Tree + Teable.Artifact + Authority subtree', () => {
  it('defines Trees and Artifacts with branded TreeNodeId, nested child keys, deep nesting without TS2589, and Folder IR compatibility', () => {
    const { Batch, NotifyBatch, OpsDashboard, OpsRunbook, WorkspaceTree } = createSampleDomain();

    expect(CoreDsl.Tree).toBe(Tree);
    expect(CoreDsl.Artifact).toBe(Artifact);
    expect(isTreeDef(WorkspaceTree)).toBe(true);
    expect(isArtifactDef(OpsRunbook)).toBe(true);
    expect(OpsRunbook._kind).toBe('Artifact');
    expect(OpsRunbook.treeNodeKind).toBe('artifact');
    expect(OpsRunbook.resourceType).toBe('artifact');

    const nodeId: TreeNodeId<'ops/batches'> =
      Schema.decodeUnknownSync(TreeNodeIdSchema)('bnoOpsBatches001');
    expect(nodeId).toBe('bnoOpsBatches001');

    const batchesNode = WorkspaceTree.nodes.ops.batches;
    expect(isTreeNodeRef(batchesNode)).toBe(true);
    expect(batchesNode.path).toBe('ops/batches');
    expect(batchesNode.key).toBe('batches');
    expect(batchesNode.nodeKind).toBe('entity');
    expect(batchesNode.resourceType).toBe('table');
    expect(batchesNode.target).toBe(Batch);
    expect(batchesNode.targetName).toBe('Batch');

    const runbookNode = WorkspaceTree.nodes.ops.reports.runbook;
    expect(runbookNode.path).toBe('ops/reports/runbook');
    expect(runbookNode.nodeKind).toBe('artifact');
    expect(runbookNode.resourceType).toBe('artifact');
    expect(runbookNode.label).toBe('Operations Runbook');
    expect(runbookNode.target).toBe(OpsRunbook);

    expect(WorkspaceTree.resolve('ops/reports/overview')?.target).toBe(OpsDashboard);
    expect(WorkspaceTree.resolve('/ops/notify')?.target).toBe(NotifyBatch);
    expect(WorkspaceTree.byPath['logistics/board']?.nodeKind).toBe('board');

    // Subtree collection
    const opsSubtree = collectTreeSubtreeNodes(WorkspaceTree.nodes.ops);
    expect(opsSubtree.map((n) => n.path)).toEqual([
      'ops',
      'ops/batches',
      'ops/notify',
      'ops/reports',
      'ops/reports/overview',
      'ops/reports/sweep',
      'ops/reports/runbook',
    ]);
    expect(
      collectTreeSubtreeNodes(WorkspaceTree.nodes.ops, { includeRoot: false }).map((n) => n.path)
    ).not.toContain('ops');

    // Deep nesting (6 levels) compiles cleanly without hitting TS2589 depth limits
    const DeepTree = Tree.define('Deep', (t) => ({
      l1: t.folder('L1', {
        l2: t.folder('L2', {
          l3: t.folder('L3', {
            l4: t.folder('L4', {
              l5: t.folder('L5', {
                l6: t.folder('L6', {
                  leaf: t.node(Batch),
                  note: t.custom('doc', 'DeepNote'),
                }),
              }),
            }),
          }),
        }),
      }),
    }));
    expect(DeepTree.nodes.l1.l2.l3.l4.l5.l6.leaf.path).toBe('l1/l2/l3/l4/l5/l6/leaf');
    expect(DeepTree.nodes.l1.l2.l3.l4.l5.l6.note.nodeKind).toBe('doc');

    // Legacy Folder mounting + toFoldersIR backward compatibility
    const LegacyFolder = Folder.define('Legacy', [Batch, OpsDashboard], { icon: 'archive' });
    const PlainTree = Tree.define('Plain', {
      legacy: LegacyFolder,
      directBatch: Batch,
    });
    expect(PlainTree.nodes.legacy.nodeKind).toBe('folder');
    expect(PlainTree.nodes.directBatch.path).toBe('directBatch');

    const foldersIR = WorkspaceTree.toFoldersIR();
    expect(foldersIR.map((f) => f.name)).toEqual(['Operations', 'Logistics']);
    expect(foldersIR[0]!.items).toEqual([
      { kind: 'entity', name: 'Batch' },
      { kind: 'workflow', name: 'NotifyBatch' },
      {
        kind: 'folder',
        folder: {
          name: 'Reports',
          items: [
            { kind: 'dashboard', name: 'OpsOverview' },
            { kind: 'routine', name: 'NightlySweep' },
          ],
        },
      },
    ]);
  });

  it('assembles and compiles trees, auto-collects deduplicated artifacts, and validates tree targets and paths', () => {
    const {
      Batch,
      Shipment,
      BatchCreated,
      NotifyBatch,
      NightlySweep,
      OpsDashboard,
      OpsRunbook,
      WorkspaceTree,
    } = createSampleDomain();

    // Standalone assembly discovers Tree and explicit Artifact (deduplicated with tree-mounted OpsRunbook)
    const mod = Module('OpsModule', {
      entities: [Batch, Shipment],
      events: [BatchCreated],
      workflows: [NotifyBatch],
      routines: [NightlySweep],
      dashboards: [OpsDashboard],
      tree: WorkspaceTree,
      artifacts: [OpsRunbook],
    });

    const assembled = assembleModel('OpsApp', [mod]);
    const ir = compileDomainSync(assembled);

    expect(ir.trees).toHaveLength(1);
    expect(ir.trees![0]!.name).toBe('Workspace');
    expect(ir.artifacts?.map((a) => a.name)).toEqual(['OpsRunbook', 'SchemaSpec']);

    // Validation errors: UNKNOWN_TREE_NODE_TARGET and DUPLICATE_TREE_PATH
    const GhostEntity = Entity('Ghost', { name: Schema.String });
    const GhostArtifact = Artifact.markdown('GhostDoc', { content: 'hi' });
    const BadTreeA = Tree.define('BadA', (t) => ({
      ops: t.folder('Operations', {
        ghost: t.node(GhostEntity),
      }),
    }));
    const BadTreeB = Tree.define('BadB', (t) => ({
      ops: t.folder('DuplicateOps', {
        doc: t.node(GhostArtifact),
      }),
    }));

    expect(() =>
      compileDomainSync(
        Model('BrokenTrees', {
          entities: [Batch],
          trees: [BadTreeA, BadTreeB],
        })
      )
    ).toThrow(DomainCompileError);

    try {
      compileDomainSync(
        Model('BrokenTrees', {
          entities: [Batch],
          trees: [BadTreeA, BadTreeB],
        })
      );
    } catch (err) {
      if (!(err instanceof DomainCompileError)) throw err;
      const codes = new Set(err.diagnostics.map((d) => d.code));
      expect(codes.has('UNKNOWN_TREE_NODE_TARGET')).toBe(true);
      expect(codes.has('DUPLICATE_TREE_PATH')).toBe(true);
    }
  });

  it('supports TreeNodeRef in grant/allowNode/denyNode, allowTree/denyTree expansion with precedence, and resourceId resolution', () => {
    const {
      Batch,
      Shipment,
      BatchCreated,
      NotifyBatch,
      NightlySweep,
      OpsDashboard,
      OpsRunbook,
      SchemaDoc,
      WorkspaceTree,
    } = createSampleDomain();

    // Declare role BEFORE tree (lazy thunk) AND test explicit grant + denyNode override precedence
    const OpsLead = ExtendedAuthority.role('OpsLead', {
      run: (ctx) =>
        Effect.gen(function* () {
          // Subtree grant defaults descendant tables to viewer and allows folder + nested workflow/dashboard/routine/artifact
          yield* ctx.allowTree(() => WorkspaceTree.nodes.ops, {
            tableAccess: 'viewer',
            tableDeny: ['table|export'],
          });
          // Explicit grant via TreeNodeRef<'entity', typeof Batch> overrides earlier allowTree for Batch!
          yield* ctx.grant(WorkspaceTree.nodes.ops.batches, {
            access: 'editor',
            fields: { quantity: 'read-only' },
            where: (f) => f.status.neq('Closed'),
          });
          // Explicit denyNode overrides earlier allowTree for nested dashboard
          yield* ctx.denyNode(WorkspaceTree.nodes.ops.reports.overview);
          // Deny logistics subtree excluding root folder
          yield* ctx.denyTree(WorkspaceTree.nodes.logistics, { includeFolder: false });
          // Direct allowNode on root app node
          yield* ctx.allowNode(WorkspaceTree.nodes.portal);
        }),
    });

    const OpsViewer = Authority.role('OpsViewer', {
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.allowNode(WorkspaceTree.nodes.ops);
          yield* ctx.allowNode(WorkspaceTree.nodes.ops.reports);
          yield* ctx.grant(WorkspaceTree.nodes.ops.batches, { access: 'viewer' });
        }),
    });

    const matrix = ExtendedAuthority.matrix({
      enabled: true,
      defaultRole: OpsViewer,
      roles: [OpsLead, OpsViewer],
    });

    const model = Model('OpsAuthorityApp', {
      entities: [Batch, Shipment],
      events: [BatchCreated],
      workflows: [NotifyBatch],
      routines: [NightlySweep],
      dashboards: [OpsDashboard],
      trees: [WorkspaceTree],
      artifacts: [OpsRunbook, SchemaDoc],
      authority: matrix,
    });

    const ir = compileDomainSync(model);
    const opsLeadIR = ir.authority!.roles[0]!;

    // Deduplicated grants: Batch overridden to editor with fields/where; Shipment denied (enabled: false)
    expect(opsLeadIR.grants).toHaveLength(2);
    expect(opsLeadIR.grants.find((g) => g.entity === 'Batch')).toMatchObject({
      entity: 'Batch',
      access: 'editor',
      fields: { quantity: 'read-only' },
    });
    expect(opsLeadIR.grants.find((g) => g.entity === 'Shipment')).toMatchObject({
      entity: 'Shipment',
      enabled: false,
    });

    // Deduplicated nodes with targetPath; overview overridden to enabled: false; logistics folder omitted
    expect(opsLeadIR.nodes.find((n) => n.targetPath === 'ops')).toMatchObject({
      nodeType: 'folder',
      targetName: 'Operations',
      targetPath: 'ops',
    });
    expect(opsLeadIR.nodes.find((n) => n.targetPath === 'ops/reports/overview')).toMatchObject({
      nodeType: 'dashboard',
      targetName: 'OpsOverview',
      targetPath: 'ops/reports/overview',
      enabled: false,
    });
    expect(opsLeadIR.nodes.find((n) => n.targetPath === 'logistics')).toBeUndefined();
    expect(opsLeadIR.nodes.find((n) => n.targetPath === 'logistics/board')).toMatchObject({
      nodeType: 'board',
      targetPath: 'logistics/board',
      enabled: false,
    });

    const bindings: PlatformAssetBindings = {
      modelName: 'OpsAuthorityApp',
      entities: {
        Batch: {
          tableId: 'tblBatch000000001',
          primaryFieldId: 'fldBatchCode00001',
          writeMode: 'open',
          fields: {
            code: 'fldBatchCode00001',
            status: 'fldBatchStatus001',
            quantity: 'fldBatchQty000001',
          },
          fieldMeta: {
            code: { type: 'singleLineText' },
            status: { type: 'singleSelect', choices: ['Draft', 'Active', 'Closed'] },
            quantity: { type: 'number' },
          },
          views: { Grid: 'viwBatchGrid00001' },
        },
        Shipment: {
          tableId: 'tblShip0000000001',
          primaryFieldId: 'fldShipTrack00001',
          writeMode: 'open',
          fields: {
            trackingNo: 'fldShipTrack00001',
            carrier: 'fldShipCarrier001',
          },
          fieldMeta: {
            trackingNo: { type: 'singleLineText' },
            carrier: { type: 'singleLineText' },
          },
          views: { Grid: 'viwShipGrid000001' },
        },
      },
      queries: {},
      workflows: { NotifyBatch: 'wflNotify00000001' },
      routines: { NightlySweep: 'rtnSweep000000001' },
      dashboards: {
        OpsOverview: {
          id: 'dsbOps00000000001',
          widgets: {},
          hash: 'h1',
          syncedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      tree: {
        ops: {
          treeName: 'Workspace',
          path: 'ops',
          nodeKind: 'folder',
          resourceType: 'folder',
          label: 'Operations',
          nodeId: 'bnoOps00000000001',
          resourceId: 'fldResOps00000001',
        },
        'ops/reports': {
          treeName: 'Workspace',
          path: 'ops/reports',
          nodeKind: 'folder',
          resourceType: 'folder',
          label: 'Reports',
          nodeId: 'bnoReports0000001',
          resourceId: 'fldResReports0001',
        },
        'ops/notify': {
          treeName: 'Workspace',
          path: 'ops/notify',
          nodeKind: 'workflow',
          resourceType: 'workflow',
          label: 'NotifyBatch',
          nodeId: 'bnoNotify00000001',
          resourceId: 'wflNotify00000001',
        },
        'ops/reports/overview': {
          treeName: 'Workspace',
          path: 'ops/reports/overview',
          nodeKind: 'dashboard',
          resourceType: 'dashboard',
          label: 'OpsOverview',
          nodeId: 'bnoDash0000000001',
          resourceId: 'dsbOps00000000001',
        },
        'ops/reports/sweep': {
          treeName: 'Workspace',
          path: 'ops/reports/sweep',
          nodeKind: 'routine',
          resourceType: 'routine',
          label: 'NightlySweep',
          nodeId: 'bnoSweep000000001',
          resourceId: 'rtnSweep000000001',
        },
      },
    };

    const plan = emitExtendedAuthorityPlan(
      ir,
      {
        ...bindings,
        folders: undefined,
        dashboards: { OpsOverview: 'dsbOps00000000001' },
      },
      {
        appId: 'appOpsPortal00001',
      }
    )!;
    const leadCfg = plan.config.roles[0]!;

    // Folder prefers BaseNodeFolder.id (resourceId), NOT bno... nodeId!
    expect(leadCfg.nodes).toContainEqual({
      nodeType: 'folder',
      nodeId: 'fldResOps00000001',
    });
    expect(leadCfg.nodes).toContainEqual({
      nodeType: 'folder',
      nodeId: 'fldResReports0001',
    });
    expect(leadCfg.nodes).not.toContainEqual(
      expect.objectContaining({ nodeId: 'bnoOps00000000001' })
    );
    expect(leadCfg.nodes).toContainEqual({
      nodeType: 'dashboard',
      nodeId: 'dsbOps00000000001',
      enabled: false,
    });
    expect(leadCfg.nodes).toContainEqual({
      nodeType: 'app',
      nodeId: 'appOpsPortal00001',
    });

    // Unbound artifact & custom non-platform node emit non-fatal warnings without failing
    expect(plan.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('skipping unresolved artifact node (OpsRunbook)'),
        expect.stringContaining('skipping unresolved board node (ReleaseBoard)'),
      ])
    );

    // Classic emitAuthorityPlan also honors ctx.tree overrides
    const overridePlan = emitAuthorityPlan(
      ir,
      { ...bindings, tree: undefined },
      {
        appId: 'appOpsPortal00001',
        tree: {
          ops: {
            path: 'ops',
            nodeKind: 'folder',
            resourceType: 'folder',
            nodeId: 'bnoIgnored',
            resourceId: 'fldOverrideOps001',
          },
          'ops/reports': {
            path: 'ops/reports',
            nodeKind: 'folder',
            resourceType: 'folder',
            nodeId: 'bnoIgnored2',
            resourceId: 'fldOverrideRep001',
          },
        },
      }
    )!;
    expect(overridePlan.config.roles[1]!.nodes).toEqual([
      { nodeType: 'folder', nodeId: 'fldOverrideOps001' },
      { nodeType: 'folder', nodeId: 'fldOverrideRep001' },
    ]);
  });

  it('compiles compileTreePlan with root ordering, treeNodes metadata, artifact warnings, L3 handoff, and self-contained tree.ts across targets', () => {
    const {
      Batch,
      Shipment,
      BatchCreated,
      NotifyBatch,
      NightlySweep,
      OpsDashboard,
      OpsRunbook,
      SchemaDoc,
      WorkspaceTree,
    } = createSampleDomain();

    const LegacyExtra = Folder.define('LegacyArchive', [Shipment]);
    const model = Model('TreeCodegenApp', {
      entities: [Batch, Shipment],
      events: [BatchCreated],
      workflows: [NotifyBatch],
      routines: [NightlySweep],
      dashboards: [OpsDashboard],
      trees: [WorkspaceTree],
      folders: [LegacyExtra],
      artifacts: [OpsRunbook, SchemaDoc],
    });
    const ir = compileDomainSync(model);

    const bindings: PlatformAssetBindings = {
      modelName: 'TreeCodegenApp',
      entities: {
        Batch: {
          tableId: 'tblBatch000000001',
          primaryFieldId: 'fldBatchCode00001',
          writeMode: 'open',
          fields: { code: 'fldBatchCode00001', status: 'fldBatchStatus001', quantity: 'fldQty001' },
          fieldMeta: {
            code: { type: 'singleLineText' },
            status: { type: 'singleSelect', choices: ['Draft', 'Active', 'Closed'] },
            quantity: { type: 'number' },
          },
          views: { Grid: 'viwBatch000000001' },
        },
        Shipment: {
          tableId: 'tblShip0000000001',
          primaryFieldId: 'fldShip0000000001',
          writeMode: 'open',
          fields: { trackingNo: 'fldShip0000000001', carrier: 'fldCarrier0000001' },
          fieldMeta: {
            trackingNo: { type: 'singleLineText' },
            carrier: { type: 'singleLineText' },
          },
          views: { Grid: 'viwShip0000000001' },
        },
      },
      queries: {},
      workflows: { NotifyBatch: 'wflNotify00000001' },
      routines: { NightlySweep: 'rtnSweep000000001' },
      dashboards: {
        OpsOverview: {
          id: 'dsbOps00000000001',
          widgets: {},
          hash: 'h1',
          syncedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      tree: {
        ops: {
          path: 'ops',
          nodeKind: 'folder',
          resourceType: 'folder',
          nodeId: 'bnoOps00000000001',
          resourceId: 'fldResOps00000001',
        },
      },
    };

    // compileFolderTreePlan remains backward compatible
    const legacyPlan = compileFolderTreePlan([LegacyExtra], bindings);
    expect(legacyPlan.folders.map((f) => f.path)).toEqual(['LegacyArchive']);

    // compileTreePlan handles root ordering, nested folders, leaves, and non-fatal artifact unsupported status
    const treePlan = compileTreePlan(ir.trees ?? [], [LegacyExtra], bindings, {
      appId: 'appPortal00000001',
    });

    expect(treePlan.folders.map((f) => ({ path: f.path, depth: f.depth }))).toEqual([
      { path: 'ops', depth: 0 },
      { path: 'logistics', depth: 0 },
      { path: 'LegacyArchive', depth: 0 },
      { path: 'ops/reports', depth: 1 },
    ]);

    const rootMoves = treePlan.moves.filter((m) => m.targetFolderPath === null);
    expect(rootMoves.map((m) => ({ path: m.itemPath, orderIndex: m.orderIndex }))).toEqual([
      { path: 'portal', orderIndex: 0 },
      { path: 'ops', orderIndex: 1 },
      { path: 'logistics', orderIndex: 2 },
      { path: 'LegacyArchive', orderIndex: 4 },
    ]);

    expect(treePlan.treeNodes['ops']?.resourceId).toBe('fldResOps00000001');
    expect(treePlan.treeNodes['ops/batches']?.resourceId).toBe('tblBatch000000001');
    expect(treePlan.treeNodes['ops/reports/runbook']?.platformUnsupportedReason).toContain(
      'artifact_node'
    );
    expect(treePlan.treeNodes['spec']?.platformUnsupportedReason).toContain('artifact_node');
    expect(treePlan.artifacts.map((a) => a.path)).toEqual(['ops/reports/runbook', 'spec']);
    expect(treePlan.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Artifact node 'ops/reports/runbook'"),
        expect.stringContaining("Custom node 'logistics/board'"),
      ])
    );

    // L1 platform_assets + L3 artifact_node handoff
    const handoff = emitDomainHandoff(ir, { target: 'nextjs', bindings });
    const platformClaim = handoff.report.claimed.find((c) => c.area === 'platform_assets');
    expect(platformClaim?.tier).toBe('L1_platform');
    expect(platformClaim?.summary).toContain('1 Tree(s)');
    expect(platformClaim?.artifacts).toContain('lib/domain/tree.ts');

    const artifactObligations = handoff.report.obligations.filter(
      (o) => o.category === 'artifact_node'
    );
    expect(artifactObligations).toHaveLength(2);
    expect(artifactObligations[0]).toMatchObject({
      id: 'artifact:OpsRunbook',
      category: 'artifact_node',
      targetFiles: ['lib/domain/tree.ts'],
    });

    // Target codegen across nextjs, tanstack, standalone
    const nextFiles = generateTargetArtifacts('nextjs', ir, { bindings });
    const tanFiles = generateTargetArtifacts('tanstack', ir, { bindings });
    const standaloneFiles = generateTargetArtifacts('standalone', ir, { bindings });

    const nextTreeTs = nextFiles.find((f) => f.path === 'lib/domain/tree.ts')?.content;
    const tanTreeTs = tanFiles.find((f) => f.path === 'src/domain/tree.ts')?.content;
    const standaloneTreeTs = standaloneFiles.find((f) => f.path === 'server/tree.ts')?.content;

    expect(nextTreeTs).toBeDefined();
    expect(tanTreeTs).toBeDefined();
    expect(standaloneTreeTs).toBeDefined();

    for (const code of [nextTreeTs!, tanTreeTs!, standaloneTreeTs!]) {
      expect(code).not.toMatch(/\bimport\b/);
      expect(code).not.toMatch(/from\s+['"]@teable\/v2-domain/);
      expect(code).toContain('export const DOMAIN_TREES');
      expect(code).toContain('export const DOMAIN_TREE_BINDINGS');
      expect(code).toContain('export const DOMAIN_ARTIFACTS');
      expect(code).toContain('export function getTreeNodeBinding');

      // Transpile & verify strict TypeScript syntax + runtime exports
      const transpiled = ts.transpileModule(code, {
        reportDiagnostics: true,
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          strict: true,
        },
      });
      expect(transpiled.diagnostics ?? []).toEqual([]);

      const exportsObj: Record<string, unknown> = {};
      const modObj = { exports: exportsObj };
      const fn = new Function('exports', 'module', transpiled.outputText);
      fn(modObj.exports, modObj);
      const getBinding = Reflect.get(exportsObj, 'getTreeNodeBinding');
      expect(typeof getBinding).toBe('function');
      if (typeof getBinding !== 'function') throw new Error('Expected getTreeNodeBinding function');
      expect(getBinding('ops')).toMatchObject({
        nodeId: 'bnoOps00000000001',
        resourceId: 'fldResOps00000001',
      });
      expect(getBinding('ops/batches')).toMatchObject({ resourceId: 'tblBatch000000001' });
      const emittedArtifacts: unknown = Reflect.get(exportsObj, 'DOMAIN_ARTIFACTS');
      expect(Array.isArray(emittedArtifacts) && emittedArtifacts.length === 2).toBe(true);
    }
  });
});
