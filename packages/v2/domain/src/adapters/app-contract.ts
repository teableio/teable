import type { CompiledQueryLibraryIR } from '../core/platform-assets-dsl';
import {
  buildStoriesReport,
  renderStoriesMarkdown,
  type DeclarativeStoriesSummary,
  type StoriesReport,
} from '../core/story-bdd';
import type {
  CompiledCommandIR,
  CompiledDomainIR,
  CompiledPageIR,
  CompiledQueryIR,
  CompiledStoryMetaIR,
  CompiledWorkflowIR,
  DomainBindings,
  WorkflowStepIR,
} from '../core/types';
import { findAutoEmailIntegration, getReactiveRules } from './target-emitters';
import { requiresModelDecide, toSagaSymbolNames } from './target-shared';

export type StoryArtifactOptions = {
  readonly storiesSummary?: DeclarativeStoriesSummary;
  readonly storiesReport?: StoriesReport;
};

export type AppContractArtifacts = {
  readonly commandsTs: string;
  readonly entityMetaJson: string;
  readonly mcpToolsJson: string;
  readonly storiesMd?: string;
  readonly storiesReportJson?: string;
};

export type ResolvedStoriesArtifacts = {
  readonly storiesMd: string;
  readonly storiesReportJson: string;
  readonly report?: StoriesReport;
};

function summaryFromStoriesReport(report: StoriesReport): DeclarativeStoriesSummary {
  return {
    total: report.total,
    passed: report.passed,
    failed: report.failed,
    mode: report.mode,
    durationMs: report.durationMs,
    results: report.stories,
  };
}

function buildSpecOnlyStoriesReport(
  modelName: string,
  stories: ReadonlyArray<CompiledStoryMetaIR>
) {
  const byFeature = new Map<string, CompiledStoryMetaIR[]>();
  const tagCounts: Record<string, number> = {};
  for (const story of stories) {
    const feat = story.feature ?? 'General';
    const list = byFeature.get(feat) ?? [];
    list.push(story);
    byFeature.set(feat, list);
    for (const tag of story.tags ?? []) {
      tagCounts[tag] = (tagCounts[tag] ?? 0) + 1;
    }
  }
  const features = Array.from(byFeature.entries()).map(([feature, list]) => {
    const criteriaSet = new Set<string>();
    for (const s of list) {
      for (const c of s.acceptanceCriteria ?? []) {
        criteriaSet.add(c);
      }
    }
    return {
      feature,
      total: list.length,
      acceptanceCriteria: Array.from(criteriaSet),
      stories: list,
    };
  });
  return {
    modelName,
    generatedAt: new Date().toISOString(),
    mode: 'spec' as const,
    status: 'defined' as const,
    total: stories.length,
    passed: 0,
    failed: 0,
    features,
    tags: tagCounts,
    stories,
  };
}

function renderSpecOnlyStoriesMarkdown(
  modelName: string,
  stories: ReadonlyArray<CompiledStoryMetaIR>
): string {
  const spec = buildSpecOnlyStoriesReport(modelName || 'Domain', stories);
  const lines: string[] = [
    `# ${modelName} — Stories Specification`,
    '',
    `- **Status**: DEFINED (${stories.length} stories; runtime verification not run yet)`,
    `- **Features**: ${spec.features.length}`,
    '',
  ];
  for (const feat of spec.features) {
    lines.push(`## Feature: ${feat.feature} (${feat.total})`, '');
    if (feat.acceptanceCriteria.length > 0) {
      lines.push('**Acceptance Criteria:**');
      for (const ac of feat.acceptanceCriteria) {
        lines.push(`- ${ac}`);
      }
      lines.push('');
    }
    for (const st of feat.stories) {
      const tagSuffix = st.tags?.length ? ` [${st.tags.join(', ')}]` : '';
      lines.push(`### ${st.name}${tagSuffix}`);
      if (st.actor) lines.push(`- **Actor**: ${st.actor}`);
      if (st.goal) lines.push(`- **Goal**: ${st.goal}`);
      if (st.steps.length > 0) {
        lines.push('- **Steps**:');
        for (const step of st.steps) {
          lines.push(
            `  - \`${step.kind}\` -> \`${step.target}\`${step.label ? ` (${step.label})` : ''}`
          );
        }
      }
      lines.push('');
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}

export function resolveStoriesArtifacts(
  ir: CompiledDomainIR,
  options?: StoryArtifactOptions
): ResolvedStoriesArtifacts | undefined {
  if (options?.storiesSummary) {
    const report = options.storiesReport ?? buildStoriesReport(options.storiesSummary);
    return {
      storiesMd: renderStoriesMarkdown(ir.modelName, options.storiesSummary),
      storiesReportJson: JSON.stringify(report, null, 2),
      report,
    };
  }
  if (options?.storiesReport) {
    const summary = summaryFromStoriesReport(options.storiesReport);
    return {
      storiesMd: renderStoriesMarkdown(ir.modelName, summary),
      storiesReportJson: JSON.stringify(options.storiesReport, null, 2),
      report: options.storiesReport,
    };
  }
  if (ir.stories && ir.stories.length > 0) {
    const report = buildSpecOnlyStoriesReport(ir.modelName, ir.stories);
    return {
      storiesMd: renderSpecOnlyStoriesMarkdown(ir.modelName, ir.stories),
      storiesReportJson: JSON.stringify(report, null, 2),
    };
  }
  return undefined;
}

export function summarizeStoriesCoverageLines(
  ir: CompiledDomainIR,
  options?: StoryArtifactOptions
): ReadonlyArray<string> {
  const report =
    options?.storiesReport ??
    (options?.storiesSummary ? buildStoriesReport(options.storiesSummary) : undefined);
  if (report) {
    const pct = Math.round(report.passRate * 100);
    const lines = [
      '## Stories & Acceptance Coverage (`teable/STORIES.md`, `teable/stories.report.json`)',
      `- Verified: **${report.passed}/${report.total}** passed (${pct}%, mode: \`${report.mode}\`, failed: ${report.failed})`,
    ];
    for (const feat of report.features) {
      lines.push(
        `- Feature **${feat.feature}**: ${feat.passed}/${feat.total} passed${
          feat.acceptanceCriteria.length > 0 ? ` (criteria: ${feat.acceptanceCriteria.length})` : ''
        }`
      );
    }
    return [...lines, ''];
  }
  if (ir.stories && ir.stories.length > 0) {
    const features = Array.from(new Set(ir.stories.map((s) => s.feature ?? 'General')));
    const lines = [
      '## Stories & Acceptance Coverage (`teable/STORIES.md`, `teable/stories.report.json`)',
      `- Defined stories: **${ir.stories.length}** across ${features.length} feature(s) (${features.join(', ')})`,
      ...ir.stories.map(
        (s) =>
          `- **${s.name}**${s.feature ? ` [${s.feature}]` : ''}: ${s.steps.length} step(s)${
            s.goal ? ` — ${s.goal}` : ''
          }`
      ),
    ];
    return [...lines, ''];
  }
  return [];
}

function toContractPascalCase(input: string): string {
  return input
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function contractEffectiveGuard(page: CompiledPageIR): {
  readonly mode: 'public' | 'required' | 'role';
  readonly roles: ReadonlyArray<string>;
} {
  const roles = Array.from(new Set([...(page.auth?.roles ?? []), ...(page.middlewareRoles ?? [])]));
  if (roles.length > 0) return { mode: 'role', roles };
  if (page.auth) return { mode: page.auth.mode, roles: [] };
  if (page.middleware.length > 0 || page.middlewarePolicies?.length) {
    return { mode: 'required', roles: [] };
  }
  return { mode: 'public', roles: [] };
}

function formatQueryRowShape(q: CompiledQueryIR): string {
  const fields: string[] = [];
  if (q.kind === 'records' && !q.select.some((s) => s.alias === 'id')) {
    fields.push('id: string');
  }
  for (const s of q.select) {
    fields.push(`${s.alias}`);
  }
  for (const g of q.groupBy) {
    fields.push(`${g.alias}?`);
  }
  for (const a of q.aggregates) {
    fields.push(`${a.alias}: number | null`);
  }
  return `{ ${fields.join(', ')} }`;
}

function formatCommandInputFields(cmd: CompiledCommandIR): string {
  if (!cmd.inputFields || cmd.inputFields.length === 0) {
    return cmd.kind === 'update' || cmd.kind === 'delete' ? '{ id: string }' : '{}';
  }
  return `{ ${cmd.inputFields
    .map((f) => `${f.name}${f.optional ? '?' : ''}: ${f.type}`)
    .join(', ')} }`;
}

function formatParamListSig(
  params: ReadonlyArray<{
    readonly name: string;
    readonly optional?: boolean;
    readonly type: string;
  }>
): string {
  if (params.length === 0) return '';
  return `{ ${params.map((p) => `${p.name}${p.optional ? '?' : ''}: ${p.type}`).join(', ')} }`;
}

function summarizePageContract(
  page: CompiledPageIR,
  queryMap: ReadonlyMap<string, CompiledQueryIR>
): string[] {
  const pascal = toContractPascalCase(page.name);
  const guard = contractEffectiveGuard(page);
  const authLabel = guard.mode === 'role' ? `role:[${guard.roles.join(',')}]` : guard.mode;
  const paramSig = formatParamListSig(page.params);
  const out = [
    `- **${page.name}** (\`${page.route}\`, auth: \`${authLabel}\`): \`load${pascal}Data(${paramSig})\` / \`use${pascal}PageData(${paramSig})\``,
  ];
  if (page.queries.length > 0) {
    const retParts = page.queries.map((pq) => {
      const q = queryMap.get(pq.queryName);
      if (!q) return `${pq.alias}: readonly unknown[]`;
      const rowShape = formatQueryRowShape(q);
      return q.kind === 'aggregate'
        ? `${pq.alias}: readonly ${rowShape}[] (AGGREGATE ARRAY — NOT scalar; e.g. \`const row = data.${pq.alias}[0]\`)`
        : `${pq.alias}: readonly ${toContractPascalCase(q.name)}Row[] (${rowShape})`;
    });
    out.push(`  - returns: { ${retParts.join('; ')} }`);
  } else {
    out.push('  - returns: `{}`');
  }
  if (page.actions.length > 0) {
    out.push(
      `  - actions: ${page.actions.map((a) => `${a.alias}: \`use${toContractPascalCase(a.commandName)}()\``).join(', ')}`
    );
  }
  return out;
}

function toContractCamelCase(input: string): string {
  const pascal = toContractPascalCase(input);
  return pascal.length > 0 ? pascal.charAt(0).toLowerCase() + pascal.slice(1) : '';
}

function summarizeQuerySection(queries: ReadonlyArray<CompiledQueryIR>): string[] {
  if (queries.length === 0) return [];
  const lines = ['## Queries (`lib/domain/queries.ts`, `lib/domain/react.ts`)'];
  for (const q of queries) {
    const pascal = toContractPascalCase(q.name);
    const paramSig = formatParamListSig(q.params);
    const kindLabel = q.kind === 'aggregate' ? 'aggregate[] (ALWAYS ARRAY)' : 'records[]';
    lines.push(
      `- **${q.name}** [${kindLabel}]: \`query${pascal}(${paramSig})\` / \`use${pascal}Query(${paramSig})\` -> \`readonly ${formatQueryRowShape(q)}[]\``
    );
  }
  lines.push('');
  return lines;
}

function summarizeCommandSection(commands: ReadonlyArray<CompiledCommandIR>): string[] {
  if (commands.length === 0) return [];
  const lines = ['## Commands (`lib/domain/actions.ts`, `lib/domain/react.ts`)'];
  for (const cmd of commands) {
    const pascal = toContractPascalCase(cmd.name);
    const rejects = cmd.rejects.length > 0 ? ` rejects:[${cmd.rejects.join('|')}]` : '';
    lines.push(
      `- \`use${pascal}()\` -> \`{ execute(input), mutate(input), mutateAsync(input), isPending, error, data, reset }\` | \`${cmd.name}Action(input)\` (${cmd.kind} \`${cmd.targetEntity}\`, input: \`${formatCommandInputFields(cmd)}\`${rejects})`
    );
  }
  lines.push('');
  return lines;
}

function formatSagaInputFields(saga: NonNullable<CompiledDomainIR['sagas']>[number]): string {
  if (!saga.inputFields || saga.inputFields.length === 0) return 'Record<string, unknown>';
  return `{ ${saga.inputFields
    .map((f) => `${f.name}${f.optional ? '?' : ''}: ${f.type}`)
    .join(', ')} }`;
}

function summarizeSagaSection(sagas: CompiledDomainIR['sagas']): string[] {
  if (!sagas || sagas.length === 0) return [];
  const lines = [
    '## Sagas (`lib/domain/actions.ts`, `lib/domain/react.ts`, `lib/domain/effects.ts`, `lib/domain/sagas-custom.ts`)',
  ];
  for (const saga of sagas) {
    const syms = toSagaSymbolNames(saga.name);
    const stepSummary =
      saga.steps.length > 0
        ? saga.steps.map((s) => (s.hasCompensation ? `${s.name}(compensate)` : s.name)).join(' -> ')
        : `mode:${saga.mode}`;
    const rejects = saga.rejects.length > 0 ? ` rejects:[${saga.rejects.join('|')}]` : '';
    lines.push(
      `- **${saga.name}** (steps: \`${stepSummary}\`): \`${syms.hookFn}()\` / \`${syms.actionFn}(input)\` / \`${syms.effectFn}(input)\` / \`POST /api/domain/saga/${saga.name}\` (input: \`${formatSagaInputFields(saga)}\`${rejects})`
    );
  }
  lines.push('');
  return lines;
}

function summarizeExternalServiceSection(
  externalServices: CompiledDomainIR['externalServices']
): string[] {
  if (!externalServices || externalServices.length === 0) return [];
  const lines = [
    '## External Services (`lib/domain/services-live.ts`, `lib/domain/services-custom.ts`)',
  ];
  for (const svc of externalServices) {
    const ops = svc.operations.map((o) => o.name).join(', ');
    if (svc.integration?.autoSynthesized) {
      const selfTag = svc.integration.selfContainedSynthesizable
        ? ` (` +
          `\`domainExternalServices.${svc.name}\` + \`createAutoExternalServiceLayers()\`` +
          `)`
        : ' (runtime-live via `domainImportPath`)';
      lines.push(
        `- **${svc.name}** [auto-wired via \`${svc.integration.alias}\` (${svc.integration.toolkit})]: ops=[${ops}]${selfTag}`
      );
    } else {
      lines.push(
        `- **${svc.name}** [manual]: ops=[${ops}] — implement \`${svc.name}.live(...)\` in \`services-custom.ts\``
      );
    }
  }
  lines.push('');
  return lines;
}

function summarizeQueryLibrarySection(
  queryLibrary: ReadonlyArray<CompiledQueryLibraryIR> | undefined
): string[] {
  if (!queryLibrary || queryLibrary.length === 0) return [];
  const lines = [
    '## Query Library (`lib/domain/query-library.ts`, `lib/domain/query-library.client.ts`)',
  ];
  for (const ql of queryLibrary) {
    const paramsSig = formatParamListSig(ql.params);
    lines.push(
      `- \`client.${toContractCamelCase(ql.name)}(${paramsSig})\` / \`use${toContractPascalCase(ql.name)}LibraryQuery(${paramsSig})\`${ql.summary ? ` — ${ql.summary}` : ''}`
    );
  }
  lines.push('');
  return lines;
}

function summarizeEntitySection(entities: CompiledDomainIR['entities']): string[] {
  if (entities.length === 0) return [];
  const lines = ['## Entities'];
  for (const e of entities) {
    const ownerTag = e.ownership === 'external' ? ' [external]' : '';
    const viewNames = e.views.map((v) => `${v.name}:${v.type}`).join(', ');
    lines.push(
      `- **${e.name}**${ownerTag}: ${e.fields.length} fields (primary: \`${e.primaryFieldName}\`, views: [${viewNames}])`
    );
  }
  lines.push('');
  return lines;
}

export type DomainHandoffTier = 'L1_platform' | 'L2_target_codegen' | 'L3_agent_handoff';
export type DomainHandoffSeverity = 'required' | 'recommended' | 'info';
export type DomainHandoffCategory =
  | 'saga'
  | 'domain_event_workflow'
  | 'external_service'
  | 'secret_binding'
  | 'integration_binding'
  | 'custom_invariant'
  | 'command_decide'
  | 'projection_read_barrier'
  | 'workflow_background_execution'
  | 'workflow_event_delivery'
  | 'custom_middleware'
  | 'policy_or_projection_scope'
  | 'artifact_node'
  | 'page_ui';

export type DomainHandoffClaimedItem = {
  readonly tier: 'L1_platform' | 'L2_target_codegen';
  readonly area: string;
  readonly count: number;
  readonly summary: string;
  readonly artifacts?: ReadonlyArray<string>;
};

export type DomainHandoffCredentialStatus =
  | 'granted'
  | 'deferred_no_resource'
  | 'personal_only_ungranted'
  | 'connected_ungranted'
  | 'unbound_slot'
  | 'missing';

export type DomainHandoffCredentialRequest = {
  readonly kind: 'secret' | 'connection';
  readonly alias: string;
  readonly required: boolean;
  readonly status: DomainHandoffCredentialStatus;
  readonly resourceType: 'user' | 'app' | 'automation' | 'routine';
  readonly resourceId?: string;
  readonly provider?: string;
  readonly source?: 'composio' | 'native' | 'any';
  readonly slotProvisioned?: boolean;
  readonly description?: string;
  readonly requestCredentialToolParams: {
    readonly credentialType: 'secret' | 'connection';
    readonly alias: string;
    readonly resourceType?: 'app' | 'automation' | 'routine';
    readonly resourceId?: string;
    readonly provider?: string;
    readonly reason: string;
  };
  readonly cliCommand: string;
};

export type DomainHandoffPreflightSnapshot = {
  readonly ok?: boolean;
  readonly secrets?: ReadonlyArray<{
    readonly alias: string;
    readonly scope: 'user' | 'app' | 'automation' | 'routine';
    readonly required: boolean;
    readonly status: 'present' | 'missing';
    readonly grantStatus?: DomainHandoffCredentialStatus;
    readonly resourceType?: 'user' | 'app' | 'automation' | 'routine';
    readonly resourceId?: string;
    readonly description?: string;
  }>;
  readonly integrations?: ReadonlyArray<{
    readonly toolkit: string;
    readonly alias: string;
    readonly source: 'composio' | 'native' | 'any';
    readonly required: boolean;
    readonly status: 'present' | 'missing';
    readonly grantStatus?: DomainHandoffCredentialStatus;
    readonly matchedSource?: 'composio' | 'native';
    readonly resourceType?: 'app';
    readonly resourceId?: string;
    readonly description?: string;
  }>;
  readonly credentialRequests?: ReadonlyArray<DomainHandoffCredentialRequest>;
};

export type DomainHandoffObligation = {
  readonly id: string;
  readonly severity: DomainHandoffSeverity;
  readonly category: DomainHandoffCategory;
  readonly subject: string;
  readonly reason: string;
  readonly prompt: string;
  readonly targetFiles: ReadonlyArray<string>;
  readonly relatedAssets?: ReadonlyArray<string>;
  readonly credentialRequest?: DomainHandoffCredentialRequest;
};

export type DomainHandoffReport = {
  readonly modelName: string;
  readonly target: string;
  readonly hasDomainImportPath: boolean;
  readonly schemaOnly: boolean;
  readonly silentFallbacksAllowed: false;
  readonly requiredCount: number;
  readonly recommendedCount: number;
  readonly infoCount: number;
  readonly doNotEditPaths: ReadonlyArray<string>;
  readonly claimed: ReadonlyArray<DomainHandoffClaimedItem>;
  readonly obligations: ReadonlyArray<DomainHandoffObligation>;
};

export type DomainHandoffArtifacts = {
  readonly report: DomainHandoffReport;
  readonly handoffMd: string;
  readonly handoffJson: string;
};

export type DomainHandoffOptions = {
  readonly target?: string;
  readonly bindings?: DomainBindings;
  readonly appId?: string;
  readonly preflight?: DomainHandoffPreflightSnapshot;
  readonly hasDomainImportPath?: boolean;
  readonly skippedWorkflows?: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
  readonly schemaOnly?: boolean;
  readonly effectRuntime?: boolean;
};

export type DomainContractSummaryOptions = StoryArtifactOptions & {
  readonly handoff?: DomainHandoffOptions;
};

function resolveHandoffTargetPaths(target: string): {
  readonly domainDir: string;
  readonly apiDir?: string;
  readonly doNotEditPaths: ReadonlyArray<string>;
} {
  switch (target) {
    case 'tanstack':
      return {
        domainDir: 'src/domain',
        apiDir: 'src/routes/api/domain',
        doNotEditPaths: [
          'src/domain/**',
          'src/routes/api/domain/**',
          'teable/domain.bindings.json',
        ],
      };
    case 'standalone':
      return {
        domainDir: 'server',
        doNotEditPaths: ['server/**', 'client/**', 'teable/domain.bindings.json'],
      };
    case 'nextjs':
    default:
      return {
        domainDir: 'lib/domain',
        apiDir: 'app/api/domain',
        doNotEditPaths: ['lib/domain/**', 'app/api/domain/**', 'teable/domain.bindings.json'],
      };
  }
}

function workflowStepsContainKind(
  steps: ReadonlyArray<WorkflowStepIR>,
  kind: WorkflowStepIR['kind']
): boolean {
  for (const step of steps) {
    if (step.kind === kind) return true;
    if (step.then && workflowStepsContainKind(step.then, kind)) return true;
    if (step.else && workflowStepsContainKind(step.else, kind)) return true;
    if (step.repeatBody && workflowStepsContainKind(step.repeatBody, kind)) return true;
    if (step.elseIf) {
      for (const branch of step.elseIf) {
        if (workflowStepsContainKind(branch.then, kind)) return true;
      }
    }
  }
  return false;
}

function buildHandoffClaimedItems(
  ir: CompiledDomainIR,
  opts: {
    readonly target: string;
    readonly schemaOnly: boolean;
    readonly effectRuntime: boolean;
    readonly domainDir: string;
    readonly apiDir?: string;
    readonly hasBindings: boolean;
    readonly reactiveRuntime: boolean;
    readonly hasDomainImportPath: boolean;
    readonly remoteWorkflows: ReadonlyArray<CompiledWorkflowIR>;
    readonly preflight?: DomainHandoffPreflightSnapshot;
  }
): ReadonlyArray<DomainHandoffClaimedItem> {
  const claimed: DomainHandoffClaimedItem[] = [];
  if (ir.entities.length > 0) {
    const owned = ir.entities.filter((e) => e.ownership !== 'external').length;
    const external = ir.entities.length - owned;
    const viewCount = ir.entities.reduce((sum, e) => sum + e.views.length, 0);
    claimed.push({
      tier: 'L1_platform',
      area: 'entities_and_views',
      count: ir.entities.length,
      summary: `${owned} owned + ${external} external entity table(s), ${viewCount} view(s)`,
      artifacts: ['teable/domain.bindings.json'],
    });
  }
  const treeCount = ir.trees?.length ?? 0;
  const assetCount =
    (ir.queryLibrary?.length ?? 0) +
    (ir.dashboards?.length ?? 0) +
    (ir.folders?.length ?? 0) +
    treeCount;
  if (assetCount > 0) {
    claimed.push({
      tier: 'L1_platform',
      area: 'platform_assets',
      count: assetCount,
      summary: `${ir.queryLibrary?.length ?? 0} QueryLibrary, ${ir.dashboards?.length ?? 0} Dashboard(s), ${ir.folders?.length ?? 0} Folder(s), ${treeCount} Tree(s)`,
      artifacts: [
        'teable/domain.bindings.json',
        ...(!opts.schemaOnly && (treeCount > 0 || (ir.artifacts?.length ?? 0) > 0)
          ? [`${opts.domainDir}/tree.ts`]
          : []),
      ],
    });
  }
  if (ir.auth || ir.authority) {
    const roleCount = ir.authority?.roles.length ?? 0;
    claimed.push({
      tier: 'L1_platform',
      area: 'auth_and_authority',
      count: (ir.auth ? 1 : 0) + roleCount,
      summary: `AuthN=${ir.auth ? ir.auth.providers.join(',') : 'none'}, AuthorityMatrix=${roleCount} role(s)`,
      artifacts: opts.schemaOnly
        ? ['teable/domain.bindings.json']
        : [`${opts.domainDir}/auth.ts`, 'teable/auth-manifest.json'],
    });
  }
  if (opts.remoteWorkflows.length > 0 || ir.routines.length > 0) {
    claimed.push({
      tier: 'L1_platform',
      area: 'automation_and_routines',
      count: opts.remoteWorkflows.length + ir.routines.length,
      summary: `${opts.remoteWorkflows.length} native Automation Workflow(s), ${ir.routines.length} Routine(s)`,
      artifacts: ['teable/domain.bindings.json'],
    });
  }
  const preflightCount = (ir.secrets?.length ?? 0) + (ir.integrations?.length ?? 0);
  if (preflightCount > 0) {
    const missingCount = opts.preflight?.credentialRequests?.length ?? 0;
    const summary =
      opts.preflight && missingCount > 0
        ? `${preflightCount - missingCount}/${preflightCount} Secret(s)/Integration(s) verified at preflight; ${missingCount} pending resource grant/binding`
        : `${ir.secrets?.length ?? 0} Secret(s) and ${ir.integrations?.length ?? 0} Integration(s) verified at preflight`;
    claimed.push({
      tier: 'L1_platform',
      area: 'preflight_dependencies',
      count: preflightCount,
      summary,
    });
  }

  if (!opts.schemaOnly) {
    if (ir.queries.length > 0) {
      claimed.push({
        tier: 'L2_target_codegen',
        area: 'queries',
        count: ir.queries.length,
        summary: `${ir.queries.length} typed query handler(s) and React/query helpers for target '${opts.target}'`,
        artifacts: [`${opts.domainDir}/queries.ts`, 'teable/domain.queries.yaml'],
      });
    }
    if (ir.commands.length > 0) {
      claimed.push({
        tier: 'L2_target_codegen',
        area: 'commands',
        count: ir.commands.length,
        summary: `${ir.commands.length} command entrypoint(s), typed rejections, and ${opts.hasBindings ? 'remote-bridge + ' : ''}runtime-live wiring`,
        artifacts: [
          `${opts.domainDir}/effects.ts`,
          `${opts.domainDir}/runtime-live.ts`,
          ...(opts.apiDir ? [`${opts.apiDir}/[...op]`] : []),
        ],
      });
    }
    const { policies: localPolicies, workflows: localWorkflows } = getReactiveRules(
      ir,
      opts.hasBindings || opts.hasDomainImportPath
    );
    if (opts.reactiveRuntime && localWorkflows.length + localPolicies.length > 0)
      claimed.push({
        tier: 'L2_target_codegen',
        area: 'reactive_workflows_and_policies',
        count: localWorkflows.length + localPolicies.length,
        summary:
          localWorkflows.length +
          ' Workflow(s) and ' +
          localPolicies.length +
          ' Policy rule(s) dispatched by generated app commands',
        artifacts: [opts.domainDir + '/runtime-live.ts'],
      });
    if (ir.sagas && ir.sagas.length > 0) {
      claimed.push({
        tier: 'L2_target_codegen',
        area: 'sagas',
        count: ir.sagas.length,
        summary: `${ir.sagas.length} Saga entrypoint(s), typed rejections, and sagas-custom.ts LIFO runner`,
        artifacts: [
          `${opts.domainDir}/actions.ts`,
          `${opts.domainDir}/sagas-custom.ts`,
          `${opts.domainDir}/runtime-live.ts`,
          ...(opts.effectRuntime
            ? [`${opts.domainDir}/effects.ts`, `${opts.domainDir}/react.ts`]
            : []),
          ...(opts.apiDir ? [`${opts.apiDir}/[...op]`] : []),
        ],
      });
    }
    const glueCount =
      (ir.secrets?.length ?? 0) +
      (ir.integrations?.length ?? 0) +
      (ir.externalServices?.length ?? 0);
    const autoExternalCount = (ir.externalServices ?? []).filter(
      (s) => s.integration?.autoSynthesized
    ).length;
    if (opts.effectRuntime && glueCount > 0) {
      claimed.push({
        tier: 'L2_target_codegen',
        area: 'live_service_glue',
        count: glueCount,
        summary: `${ir.secrets?.length ?? 0} secret env helper(s), ${ir.integrations?.length ?? 0} integration OAuth/Composio client(s), and ${ir.externalServices?.length ?? 0} ExternalService manifest(s)${autoExternalCount > 0 ? ` (${autoExternalCount} auto-synthesized via Integration.use)` : ''} wired with preserved ${opts.domainDir}/services-custom.ts`,
        artifacts: [`${opts.domainDir}/services-live.ts`, `${opts.domainDir}/services-custom.ts`],
      });
    }
    if (ir.pages.length > 0) {
      claimed.push({
        tier: 'L2_target_codegen',
        area: 'pages_and_ui_shell',
        count: ir.pages.length,
        summary: `${ir.pages.length} Page loader(s), BFF routes, and interactive <DomainWorkspacePage> starter UI`,
        artifacts: [`${opts.domainDir}/pages.ts`],
      });
    }
    if (ir.events.length > 0) {
      claimed.push({
        tier: 'L2_target_codegen',
        area: 'realtime_sse',
        count: ir.events.length,
        summary: `${ir.events.length} event channel(s) wired via SSE / in-process EventBus`,
      });
    }
    if (ir.stories && ir.stories.length > 0) {
      claimed.push({
        tier: 'L2_target_codegen',
        area: 'stories_verification',
        count: ir.stories.length,
        summary: `${ir.stories.length} BDD acceptance story contract(s)`,
        artifacts: ['teable/STORIES.md', 'teable/stories.report.json'],
      });
    }
  }
  return claimed;
}

function resolveHandoffSecretResourceId(
  scope: 'user' | 'app' | 'automation' | 'routine',
  resourceName: string | undefined,
  appId: string | undefined,
  bindings: DomainBindings | undefined
): string | undefined {
  if (scope === 'app') return appId;
  if (scope === 'automation' && resourceName) return bindings?.workflows[resourceName];
  if (scope === 'routine' && resourceName) return bindings?.routines[resourceName];
  return undefined;
}

function buildFallbackSecretCredentialRequest(
  secret: NonNullable<CompiledDomainIR['secrets']>[number],
  appId: string | undefined,
  bindings: DomainBindings | undefined,
  status: DomainHandoffCredentialStatus = 'missing'
): DomainHandoffCredentialRequest {
  const resourceId = resolveHandoffSecretResourceId(
    secret.scope,
    secret.resourceName,
    appId,
    bindings
  );
  const resourceRef = `${secret.scope}:${resourceId ?? `<${secret.scope}Id>`}`;
  const descNote = secret.description ? ` (${secret.description})` : '';
  const reason =
    secret.scope === 'user'
      ? `Secret '${secret.alias}'${descNote} must be configured for the current user.`
      : `Secret '${secret.alias}'${descNote} must be granted to ${resourceRef} via request_credential.`;
  const cliCommand =
    secret.scope === 'user'
      ? `teable secret set --key ${secret.alias}`
      : `teable secret set --key ${secret.alias} --grant ${resourceRef} --alias ${secret.alias}`;

  return {
    kind: 'secret',
    alias: secret.alias,
    required: secret.required,
    status,
    resourceType: secret.scope,
    ...(resourceId ? { resourceId } : {}),
    ...(secret.description ? { description: secret.description } : {}),
    requestCredentialToolParams: {
      credentialType: 'secret',
      alias: secret.alias,
      ...(secret.scope !== 'user' ? { resourceType: secret.scope } : {}),
      ...(resourceId ? { resourceId } : {}),
      reason,
    },
    cliCommand,
  };
}

function buildFallbackIntegrationCredentialRequest(
  integ: NonNullable<CompiledDomainIR['integrations']>[number],
  appId: string | undefined,
  status: DomainHandoffCredentialStatus = 'missing'
): DomainHandoffCredentialRequest {
  const resourceRef = `app:${appId ?? '<appId>'}`;
  const descNote = integ.description ? ` (${integ.description})` : '';
  const reason = `Integration '${integ.toolkit}' (alias '${integ.alias}')${descNote} must be connected and granted to ${resourceRef} via request_credential.`;
  const cliCommand = `teable secret grant --type connection --id <connectionId> --resource ${resourceRef} --alias ${integ.alias}`;

  return {
    kind: 'connection',
    alias: integ.alias,
    required: integ.required,
    status,
    resourceType: 'app',
    ...(appId ? { resourceId: appId } : {}),
    provider: integ.toolkit,
    source: integ.source,
    ...(integ.description ? { description: integ.description } : {}),
    requestCredentialToolParams: {
      credentialType: 'connection',
      alias: integ.alias,
      resourceType: 'app',
      ...(appId ? { resourceId: appId } : {}),
      provider: integ.toolkit,
      reason,
    },
    cliCommand,
  };
}

function buildHandoffObligations(
  ir: CompiledDomainIR,
  opts: {
    readonly domainDir: string;
    readonly hasDomainImportPath: boolean;
    readonly schemaOnly: boolean;
    readonly effectRuntime: boolean;
    readonly skippedWorkflows: ReadonlyArray<{ readonly name: string; readonly reason: string }>;
    readonly appId?: string;
    readonly bindings?: DomainBindings;
    readonly preflight?: DomainHandoffPreflightSnapshot;
  }
): ReadonlyArray<DomainHandoffObligation> {
  const obligations: DomainHandoffObligation[] = [];
  const runtimeLiveFile = `${opts.domainDir}/runtime-live.ts`;
  const sagasCustomFile = `${opts.domainDir}/sagas-custom.ts`;
  const servicesLiveFile = `${opts.domainDir}/services-live.ts`;
  const servicesCustomFile = `${opts.domainDir}/services-custom.ts`;
  const hasGlueFiles = !opts.schemaOnly && opts.effectRuntime;
  const reactiveRuntime = !opts.schemaOnly && (opts.effectRuntime || opts.hasDomainImportPath);
  const autoEmail = reactiveRuntime ? findAutoEmailIntegration(ir) : undefined;
  const eventByName = new Map(ir.events.map((e) => [e.name, e] as const));

  for (const query of ir.queries) {
    if (!query.waitsFor?.length) continue;
    obligations.push({
      id: `query:${query.name}:waitsFor`,
      severity: 'required',
      category: 'projection_read_barrier',
      subject: query.name,
      reason: `Query '${query.name}' declares waitsFor. Reads use the current stored rows and can observe a projection before its update completes.`,
      prompt:
        'Enforce a projection checkpoint in the query handler before returning rows, or use a directly computed read model.',
      targetFiles: opts.schemaOnly ? [] : [opts.domainDir + '/queries.ts'],
      relatedAssets: query.waitsFor,
    });
  }
  const skippedNames = new Set(opts.skippedWorkflows.map((w) => w.name));
  const localOnly = new Set(getReactiveRules(ir, true).policies.map((p) => p.name));
  for (const wf of ir.workflows) {
    if (wf.active === false) continue;
    if (wf.async) {
      const event = eventByName.get(wf.event);
      const boundAutomation = Boolean(
        event &&
        event.triggerKind !== 'domainEvent' &&
        !localOnly.has(wf.name) &&
        !skippedNames.has(wf.name) &&
        opts.bindings?.workflows[wf.name] &&
        opts.bindings.workflowMeta?.[wf.name]?.active !== false
      );
      obligations.push({
        id: `workflow:${wf.name}:async`,
        severity: boundAutomation ? 'info' : 'required',
        category: 'workflow_background_execution',
        subject: wf.name,
        reason: boundAutomation
          ? 'The bound Teable Automation owns background execution.'
          : 'The async flag describes the workflow channel. App-owned steps run inline and there is no confirmed background Automation binding for this workflow.',
        prompt: boundAutomation
          ? 'Verify the bound Automation on its configured trigger.'
          : 'Use a bound native Automation for an eligible trigger, or provide a background worker if the caller must return before completion.',
        targetFiles: boundAutomation
          ? ['teable/domain.bindings.json']
          : opts.schemaOnly
            ? []
            : [runtimeLiveFile],
        relatedAssets: [wf.event],
      });
    }
    if (wf.emits?.length)
      obligations.push({
        id: `workflow:${wf.name}:emits`,
        severity: 'required',
        category: 'workflow_event_delivery',
        subject: wf.name,
        reason:
          'Workflow.emits declares event names. Publishing a completion event requires an explicit producer and payload.',
        prompt:
          'Publish the declared events after successful completion and verify receipt by each intended consumer.',
        targetFiles: opts.schemaOnly ? [] : [runtimeLiveFile],
        relatedAssets: wf.emits,
      });
  }

  if (!opts.hasDomainImportPath || opts.schemaOnly) {
    for (const command of ir.commands.filter(requiresModelDecide))
      obligations.push({
        id: 'command:' + command.name + ':decide',
        severity: 'required',
        category: 'command_decide',
        subject: command.name,
        reason:
          'The compiled command records that a decide handler exists, but runtime-live.ts was emitted without domainImportPath so decide hooks will not execute until @teable/v2-domain is resolvable.',
        prompt:
          "Do NOT edit lib/domain/runtime-live.ts directly. Ensure '@teable/v2-domain' is resolvable in node_modules (or tsconfig paths) and re-run 'teable domain sync --out . --base-id <baseId>' so runtime-live.ts wires domainImportPath automatically.",
        targetFiles: [],
      });
  }

  for (const saga of ir.sagas ?? []) {
    const syms = toSagaSymbolNames(saga.name);
    const compSteps = saga.steps.filter((s) => s.hasCompensation).map((s) => s.name);
    const stepSummary =
      saga.steps.length > 0
        ? `${saga.steps.length} step(s)${compSteps.length > 0 ? `, LIFO compensation on [${compSteps.join(', ')}]` : ''}`
        : `mode=${saga.mode}`;
    const severity: DomainHandoffSeverity =
      !opts.schemaOnly && opts.hasDomainImportPath ? 'recommended' : 'required';
    const targetFiles = opts.schemaOnly
      ? [runtimeLiveFile]
      : opts.hasDomainImportPath
        ? [runtimeLiveFile, sagasCustomFile]
        : [sagasCustomFile, runtimeLiveFile];
    const reason = opts.schemaOnly
      ? `Saga '${saga.name}' (${stepSummary}) is declared in domain IR; generate target artifacts to emit L2 endpoints, hooks, and ${sagasCustomFile}.`
      : opts.hasDomainImportPath
        ? `Saga '${saga.name}' (${stepSummary}) has generated L2 endpoints/hooks (${opts.domainDir}/actions.ts ${syms.actionFn}, ${opts.domainDir}/react.ts ${syms.hookFn}, POST /api/domain/saga/${saga.name}) wired to domainImportPath via ${runtimeLiveFile}; LIFO compensation is in-process (non-durable across restarts), and custom overrides can be placed in ${sagasCustomFile}.`
        : `Saga '${saga.name}' (${stepSummary}) has generated L2 endpoints/hooks (${opts.domainDir}/actions.ts ${syms.actionFn}, ${opts.domainDir}/react.ts ${syms.hookFn}, POST /api/domain/saga/${saga.name}), but ${runtimeLiveFile} was emitted without domainImportPath so ${syms.actionFn} requires a handler in ${sagasCustomFile} (using executeDomainSagaSteps) or wiring domainImportPath.`;
    const prompt = opts.hasDomainImportPath
      ? `Verify happy and LIFO compensation paths via ${syms.actionFn} / ${syms.hookFn} / POST /api/domain/saga/${saga.name} (or override in ${sagasCustomFile} via getCustomDomainSagaHandlers), noting in-process LIFO compensation is non-durable across restarts.`
      : `Implement '${saga.name}' in ${sagasCustomFile} via getCustomDomainSagaHandlers() + executeDomainSagaSteps (or configure domainImportPath so ${runtimeLiveFile} runs Teable.Saga.define directly); note in-process LIFO compensation is non-durable across restarts.`;
    obligations.push({
      id: `saga:${saga.name}`,
      severity,
      category: 'saga',
      subject: saga.name,
      reason,
      prompt,
      targetFiles,
      ...(saga.steps.length > 0 ? { relatedAssets: saga.steps.map((s) => s.name) } : {}),
    });
  }

  const seenSkippedWf = new Set<string>();
  for (const wf of ir.workflows) {
    if (wf.active === false) continue;
    const triggerKind = eventByName.get(wf.event)?.triggerKind;
    if (triggerKind !== 'domainEvent') continue;
    seenSkippedWf.add(wf.name);
    const usesEmail = workflowStepsContainKind(wf.steps, 'sendEmail');
    const importGap = reactiveRuntime
      ? ' Generated command hooks execute this workflow.'
      : ' Generate an app runtime to execute this workflow.';
    const emailGap = usesEmail
      ? autoEmail
        ? ' Mail is bound to integration ' + autoEmail.alias + '.'
        : ' Configure services.email, TEABLE_EMAIL_WEBHOOK_URL, or Resend credentials for sendEmail.'
      : '';
    obligations.push({
      id: `workflow:${wf.name}`,
      severity: reactiveRuntime && (!usesEmail || autoEmail) ? 'info' : 'required',
      category: 'domain_event_workflow',
      subject: wf.name,
      reason: `Workflow '${wf.name}' listens on domain event '${wf.event}', which Teable remote Automation skips and delegates to app runtime (workflowExecutionMode: 'domainEventsOnly').${importGap}${emailGap}`,
      prompt: `Ensure commands emitting '${wf.event}' run through ${runtimeLiveFile} with required live services (or bridge '${wf.event}' to a Teable Webhook/record trigger if cross-process durability or Teable Automation sendEmail is needed).`,
      targetFiles: [runtimeLiveFile],
      relatedAssets: [wf.event],
    });
  }

  for (const skipped of opts.skippedWorkflows) {
    if (
      seenSkippedWf.has(skipped.name) ||
      (reactiveRuntime &&
        ir.policies?.some(
          (p) => p.name === skipped.name && p.dispatches.some((d) => d.commandKind === 'delete')
        ))
    )
      continue;
    obligations.push({
      id: `workflow:${skipped.name}`,
      severity: 'required',
      category: 'domain_event_workflow',
      subject: skipped.name,
      reason: skipped.reason,
      prompt: `Handle workflow '${skipped.name}' in app server runtime or update its trigger in domain.ts so Teable Automation can claim it.`,
      targetFiles: [runtimeLiveFile],
    });
  }

  for (const svc of ir.externalServices ?? []) {
    const opsSummary =
      svc.operations.length > 0
        ? `operations: ${svc.operations.map((o) => o.name).join(', ')}`
        : 'custom Effect service';
    const autoInteg = svc.integration;
    if (
      autoInteg?.autoSynthesized &&
      (opts.hasDomainImportPath || autoInteg.selfContainedSynthesizable)
    ) {
      obligations.push({
        id: `externalService:${svc.name}`,
        severity: 'info',
        category: 'external_service',
        subject: svc.name,
        reason: `ExternalService '${svc.name}' (${opsSummary}) is auto-synthesized from Integration.use '${autoInteg.alias}' (${autoInteg.toolkit}); ${opts.hasDomainImportPath ? `${runtimeLiveFile} wires buildAutoExternalServicesLayers(...) automatically` : `${servicesLiveFile} emits domainExternalServices.${svc.name} & createAutoExternalServiceLayers()`} and ${servicesCustomFile} overrides take precedence.`,
        prompt: `Ensure Integration '${autoInteg.alias}' is granted in Teable (override any operation in ${servicesCustomFile} via getCustomDomainServicesOverrides().layers if needed).`,
        targetFiles: hasGlueFiles ? [servicesLiveFile, servicesCustomFile] : [runtimeLiveFile],
        ...(svc.operations.length > 0 ? { relatedAssets: svc.operations.map((o) => o.name) } : {}),
      });
      continue;
    }
    const reason = autoInteg?.autoSynthesized
      ? `ExternalService '${svc.name}' (${opsSummary}) binds integration '${autoInteg.alias}' with custom execute/mapper logic that requires domainImportPath in ${runtimeLiveFile} (or manual ${svc.name}.live(...) in ${servicesCustomFile}).`
      : `ExternalService '${svc.name}' (${opsSummary}) declares an abstract boundary; ${hasGlueFiles ? `${servicesLiveFile} supplies domainSecrets/domainIntegrations helpers while ` : ''}live implementation layers must be wired before commands calling '${svc.name}' succeed in production.`;
    obligations.push({
      id: `externalService:${svc.name}`,
      severity: 'required',
      category: 'external_service',
      subject: svc.name,
      reason,
      prompt: hasGlueFiles
        ? `Implement ${svc.name}.live({ ... }) in ${servicesCustomFile} (using domainSecrets / domainIntegrations imported from ./services-live) and return it from getCustomDomainServicesOverrides().layers.`
        : `Implement ${svc.name}.live({ ... }) and attach its Layer via buildDomainModelHooksLayer({ services: { layers: [...] } }) in ${runtimeLiveFile}.`,
      targetFiles: hasGlueFiles ? [servicesCustomFile, servicesLiveFile] : [runtimeLiveFile],
      ...(svc.operations.length > 0 ? { relatedAssets: svc.operations.map((o) => o.name) } : {}),
    });
  }

  const preflightSecrets = new Map(
    (opts.preflight?.secrets ?? []).map((s) => [s.alias, s] as const)
  );
  const preflightIntegrations = new Map(
    (opts.preflight?.integrations ?? []).map((i) => [i.alias, i] as const)
  );
  const preflightRequestsByKey = new Map(
    (opts.preflight?.credentialRequests ?? []).map((r) => [`${r.kind}:${r.alias}`, r] as const)
  );

  for (const secret of ir.secrets ?? []) {
    const pfSecret = preflightSecrets.get(secret.alias);
    const pfReq = preflightRequestsByKey.get(`secret:${secret.alias}`);
    const isMissingInPreflight = pfSecret?.status === 'missing' || Boolean(pfReq);
    const isDeferred = pfSecret?.grantStatus === 'deferred_no_resource';
    const credentialRequest =
      pfReq ??
      (pfSecret?.grantStatus === 'granted'
        ? undefined
        : buildFallbackSecretCredentialRequest(
            secret,
            opts.appId,
            opts.bindings,
            isDeferred ? 'deferred_no_resource' : 'missing'
          ));
    const severity: DomainHandoffSeverity = isMissingInPreflight
      ? secret.required
        ? 'required'
        : 'recommended'
      : secret.required
        ? 'recommended'
        : 'info';
    const grantNote = pfSecret?.grantStatus
      ? `grantStatus=${pfSecret.grantStatus}${pfSecret.resourceId ? ` on ${pfSecret.resourceType ?? secret.scope}:${pfSecret.resourceId}` : ''}`
      : 'preflight not run yet';
    const reason = isMissingInPreflight
      ? `Secret '${secret.alias}' (scope=${secret.scope}, required=${secret.required}) is NOT granted (${grantNote}).${credentialRequest?.slotProvisioned ? ' An unbound slot was provisioned on the target resource.' : ''}`
      : hasGlueFiles
        ? `Secret '${secret.alias}' (scope=${secret.scope}, required=${secret.required}, ${grantNote}) has a typed Effect getter domainSecrets.${secret.alias}() generated in ${servicesLiveFile}.`
        : `Secret '${secret.alias}' (scope=${secret.scope}, required=${secret.required}, ${grantNote}), while runtime reads must bind process.env.${secret.alias} server-side inside your ExternalService or service override.`;
    const codeStep = hasGlueFiles
      ? `Consume domainSecrets.${secret.alias}() (imported from ./services-live) inside your ExternalService.live(...) in ${servicesCustomFile}, and register its Layer in getCustomDomainServicesOverrides().`
      : `Read process.env.${secret.alias} server-side inside ExternalService.live(...) and attach via buildDomainModelHooksLayer({ services: { layers: [...] } }) (Teable AppCredentialEnvListener injects granted secrets into preview/production env).`;
    const prompt =
      isMissingInPreflight && credentialRequest
        ? `Call request_credential(${JSON.stringify(credentialRequest.requestCredentialToolParams)}) or run \`${credentialRequest.cliCommand}\`, then re-run \`teable domain sync\`. ${codeStep}`
        : codeStep;

    obligations.push({
      id: `secret:${secret.alias}`,
      severity,
      category: 'secret_binding',
      subject: secret.alias,
      reason,
      prompt,
      targetFiles: hasGlueFiles ? [servicesCustomFile, servicesLiveFile] : [runtimeLiveFile],
      ...(secret.resourceName ? { relatedAssets: [secret.resourceName] } : {}),
      ...(credentialRequest ? { credentialRequest } : {}),
    });
  }

  for (const integ of ir.integrations ?? []) {
    const pfInteg = preflightIntegrations.get(integ.alias);
    const pfReq = preflightRequestsByKey.get(`connection:${integ.alias}`);
    const isMissingInPreflight = pfInteg?.status === 'missing' || Boolean(pfReq);
    const isDeferred = pfInteg?.grantStatus === 'deferred_no_resource';
    const credentialRequest =
      pfReq ??
      (pfInteg?.grantStatus === 'granted'
        ? undefined
        : buildFallbackIntegrationCredentialRequest(
            integ,
            opts.appId,
            isDeferred ? 'deferred_no_resource' : 'missing'
          ));
    const consumed =
      autoEmail?.alias === integ.alias ||
      (reactiveRuntime &&
        (ir.externalServices ?? []).some(
          (s) =>
            s.integration?.alias === integ.alias &&
            (opts.hasDomainImportPath
              ? s.integration.autoSynthesized
              : s.integration.selfContainedSynthesizable)
        ));
    const autoGranted = consumed && !isMissingInPreflight && pfInteg?.grantStatus === 'granted';
    const severity: DomainHandoffSeverity = autoGranted
      ? 'info'
      : isMissingInPreflight
        ? integ.required
          ? 'required'
          : 'recommended'
        : integ.required
          ? 'recommended'
          : 'info';
    const grantNote = pfInteg?.grantStatus
      ? `grantStatus=${pfInteg.grantStatus}${pfInteg.resourceId ? ` on app:${pfInteg.resourceId}` : ''}`
      : 'preflight not run yet';
    const reason = isMissingInPreflight
      ? `Integration '${integ.toolkit}' (alias '${integ.alias}', source=${integ.source}) is NOT granted (${grantNote}).${credentialRequest?.slotProvisioned ? ' An unbound connection slot was provisioned on the target app.' : ''}`
      : hasGlueFiles
        ? `Integration '${integ.toolkit}' (alias '${integ.alias}', source=${integ.source}, ${grantNote}) has a typed Effect client domainIntegrations.${integ.alias} generated in ${servicesLiveFile}.`
        : `Integration '${integ.toolkit}' (alias '${integ.alias}', source=${integ.source}, ${grantNote}), and live ExternalService adapters are not auto-synthesized.`;
    const codeStep = consumed
      ? `Generated live services consume '${integ.alias}' automatically.`
      : hasGlueFiles
        ? `Consume domainIntegrations.${integ.alias} (getToken() / call(...) / actions.*) from ./services-live inside your ExternalService.live(...) in ${servicesCustomFile}, and return its Layer from getCustomDomainServicesOverrides().`
        : `Implement ExternalService.live(...) calling Teable's scaffolded lib/credentials.ts (getConnectionToken('${integ.alias}') for native OAuth or callConnection('${integ.alias}', ...) for Composio) server-side, then pass its Layer into buildDomainModelHooksLayer({ services: { layers: [...] } }).`;
    const prompt =
      isMissingInPreflight && credentialRequest
        ? `Call request_credential(${JSON.stringify(credentialRequest.requestCredentialToolParams)}) or run \`${credentialRequest.cliCommand}\`, then re-run \`teable domain sync\`. ${codeStep}`
        : codeStep;

    obligations.push({
      id: `integration:${integ.alias}`,
      severity,
      category: 'integration_binding',
      subject: `${integ.toolkit} (${integ.alias})`,
      reason,
      prompt,
      targetFiles: hasGlueFiles
        ? [servicesCustomFile, servicesLiveFile]
        : [runtimeLiveFile, 'lib/credentials.ts'],
      ...(integ.actions.length > 0 ? { relatedAssets: integ.actions } : {}),
      ...(credentialRequest ? { credentialRequest } : {}),
    });
  }

  if (ir.policies && ir.policies.length > 0) {
    obligations.push({
      id: 'scope:policies',
      severity: reactiveRuntime ? 'info' : 'required',
      category: 'policy_or_projection_scope',
      subject: `${ir.policies.length} Policy rule(s)`,
      reason: reactiveRuntime
        ? 'Generated app command hooks execute local policies. Synced record automations own remote create/update reactions.'
        : 'Generate a domain app runtime to execute policies.',
      prompt: reactiveRuntime
        ? 'Route mutations that must trigger Policies through generated app actions/endpoints rather than bypassing via direct Teable Grid edits (or duplicate deterministic reactions into Workflow.on).'
        : "Do NOT edit lib/domain/runtime-live.ts directly. Ensure '@teable/v2-domain' is resolvable in node_modules (or tsconfig paths) and re-run 'teable domain sync --out . --base-id <baseId>' so runtime-live.ts wires domainImportPath automatically.",
      targetFiles: reactiveRuntime ? [runtimeLiveFile] : [],
      relatedAssets: ir.policies.map((p) => p.name),
    });
  }

  if (ir.projections.length > 0) {
    obligations.push({
      id: 'scope:projections',
      severity: opts.hasDomainImportPath ? 'info' : 'required',
      category: 'policy_or_projection_scope',
      subject: `${ir.projections.length} Projection(s)`,
      reason: opts.hasDomainImportPath
        ? 'Projections update incrementally inside runtime-live.ts on App commands and are NOT maintained on direct Teable Web Grid edits.'
        : 'Projections exist in domain, but runtime-live.ts was emitted without domainImportPath so incremental projection updates will not fire.',
      prompt: opts.hasDomainImportPath
        ? 'Keep projection writes inside app commands/actions (or use native Teable Rollup/Lookup fields when direct Grid edits must update totals automatically).'
        : "Do NOT edit lib/domain/runtime-live.ts directly. Ensure '@teable/v2-domain' is resolvable in node_modules (or tsconfig paths) and re-run 'teable domain sync --out . --base-id <baseId>' so runtime-live.ts wires domainImportPath automatically.",
      targetFiles: opts.hasDomainImportPath ? [runtimeLiveFile] : [],
      relatedAssets: ir.projections.map((p) => `${p.name} -> ${p.writesTo}`),
    });
  }

  const customInvariantNames: string[] = [];
  for (const entity of ir.entities) {
    for (const inv of entity.invariants ?? []) {
      if (!inv.compare) {
        customInvariantNames.push(`${entity.name}.${inv.name} (${inv.rejectionTag})`);
      }
    }
  }
  if (customInvariantNames.length > 0) {
    obligations.push({
      id: 'scope:custom-invariants',
      severity: opts.hasDomainImportPath ? 'info' : 'required',
      category: 'custom_invariant',
      subject: `${customInvariantNames.length} custom Invariant.define rule(s)`,
      reason: opts.hasDomainImportPath
        ? 'Invariant.compare rules are enforced in remote-bridge.ts, whereas JS check predicates execute only in runtime-live.ts (not in Teable Web Grid UI).'
        : 'Custom JS Invariant.define predicates exist in domain, but runtime-live.ts was emitted without domainImportPath so they are inactive in app runtime.',
      prompt: opts.hasDomainImportPath
        ? 'Keep writes subject to custom JS invariants flowing through generated app commands/actions (Teable v2 database tables do not execute arbitrary TS predicates on direct Grid edits).'
        : "Do NOT edit lib/domain/runtime-live.ts directly. Ensure '@teable/v2-domain' is resolvable in node_modules (or tsconfig paths) and re-run 'teable domain sync --out . --base-id <baseId>' so runtime-live.ts wires domainImportPath automatically.",
      targetFiles: opts.hasDomainImportPath ? [runtimeLiveFile] : [],
      relatedAssets: customInvariantNames,
    });
  }

  const treeFile = `${opts.domainDir}/tree.ts`;
  const artifactPathsByName = new Map<string, string[]>();
  const collectTreeArtifactPaths = (
    nodes: ReadonlyArray<NonNullable<CompiledDomainIR['trees']>[number]['nodes'][number]>
  ) => {
    for (const node of nodes) {
      if (node.nodeKind === 'artifact') {
        const key = node.targetName ?? node.label;
        const list = artifactPathsByName.get(key) ?? [];
        list.push(node.path);
        artifactPathsByName.set(key, list);
      }
      if (node.children) collectTreeArtifactPaths(node.children);
    }
  };
  for (const tree of ir.trees ?? []) {
    collectTreeArtifactPaths(tree.nodes);
  }
  for (const art of ir.artifacts ?? []) {
    const mountedPaths = artifactPathsByName.get(art.name) ?? [];
    const pathNote = mountedPaths.length > 0 ? `, tree path(s): ${mountedPaths.join(', ')}` : '';
    const relatedAssets = [...mountedPaths, ...(art.sourcePath ? [art.sourcePath] : [])];
    obligations.push({
      id: `artifact:${art.name}`,
      severity: 'recommended',
      category: 'artifact_node',
      subject: art.title ?? art.name,
      reason: `Artifact '${art.name}' (kind=${art.kind}${pathNote}) is not hosted natively as a Teable BaseNode; generated ${treeFile} exports DOMAIN_ARTIFACTS, DOMAIN_TREES, DOMAIN_TREE_BINDINGS, and getTreeNodeBinding(path) for app-side rendering/consumption.`,
      prompt: `Consume DOMAIN_ARTIFACTS and DOMAIN_TREES from ${treeFile} (using getTreeNodeBinding(path) for bound platform IDs) to surface '${art.name}' in your app UI or docs route while leaving ${opts.domainDir}/** untouched.`,
      targetFiles: [treeFile],
      ...(relatedAssets.length > 0 ? { relatedAssets } : {}),
    });
  }

  if (!opts.schemaOnly && ir.pages.length > 0) {
    obligations.push({
      id: 'ui:pages',
      severity: 'info',
      category: 'page_ui',
      subject: `${ir.pages.length} Page route(s)`,
      reason: `Starter routes and typed hooks/loaders are generated in ${opts.domainDir}/pages.ts; visual layout polish belongs to custom app pages.`,
      prompt: `Customize page UI using generated loaders/hooks (${opts.domainDir}/pages.ts, ${opts.domainDir}/react.ts) while leaving ${opts.domainDir}/** untouched.`,
      targetFiles: ir.pages.map((p) => p.route),
      relatedAssets: ir.pages.map((p) => `${p.name} (${p.route})`),
    });
  }

  return obligations;
}

function renderHandoffMarkdown(report: DomainHandoffReport): string {
  const lines: string[] = [
    `# ${report.modelName} — Agent Handoff & Claimed Boundary (L1 / L2 / L3)`,
    '',
    `- **Target**: \`${report.target}\` | **Domain Import Wired**: \`${String(report.hasDomainImportPath)}\` | **Schema Only**: \`${String(report.schemaOnly)}\``,
    `- **Silent Fallbacks**: \`false\` (${report.requiredCount} required, ${report.recommendedCount} recommended, ${report.infoCount} info)`,
    `- **Do Not Edit Directly**: ${report.doNotEditPaths.map((p) => `\`${p}\``).join(', ')}`,
    '',
    '## Claimed Deterministically (L1 Platform + L2 Codegen)',
    '',
  ];
  if (report.claimed.length === 0) {
    lines.push('- *(none)*', '');
  } else {
    for (const item of report.claimed) {
      const tierTag = item.tier === 'L1_platform' ? 'L1 Platform' : 'L2 Codegen';
      const art = item.artifacts?.length
        ? ` — ${item.artifacts.map((a) => `\`${a}\``).join(', ')}`
        : '';
      lines.push(`- **[${tierTag}] ${item.area}** (${item.count}): ${item.summary}${art}`);
    }
    lines.push('');
  }

  lines.push('## L3 Agent Handoff Obligations (Non-Silent)', '');
  if (report.obligations.length === 0) {
    lines.push(
      '- All declared Effect primitives are claimed deterministically by L1 Platform and L2 Target Codegen.',
      ''
    );
  } else {
    for (const ob of report.obligations) {
      const badge = ob.severity.toUpperCase();
      lines.push(`### [${badge}] \`${ob.id}\` — ${ob.subject}`);
      lines.push(`- **Reason**: ${ob.reason}`);
      lines.push(`- **Next Action / Prompt**: ${ob.prompt}`);
      if (ob.targetFiles.length > 0) {
        lines.push(`- **Target Files**: ${ob.targetFiles.map((f) => `\`${f}\``).join(', ')}`);
      }
      if (ob.relatedAssets && ob.relatedAssets.length > 0) {
        lines.push(`- **Related Assets**: ${ob.relatedAssets.map((a) => `\`${a}\``).join(', ')}`);
      }
      if (ob.credentialRequest) {
        lines.push(
          `- **Grant Status**: \`${ob.credentialRequest.status}\` (slot provisioned: \`${String(Boolean(ob.credentialRequest.slotProvisioned))}\`)`
        );
        lines.push(
          `- **\`request_credential\` Params**: \`${JSON.stringify(ob.credentialRequest.requestCredentialToolParams)}\``
        );
        lines.push(`- **CLI Command**: \`${ob.credentialRequest.cliCommand}\``);
      }
      lines.push('');
    }
  }
  return lines.join('\n').trimEnd() + '\n';
}

export function emitDomainHandoff(
  ir: CompiledDomainIR,
  options: DomainHandoffOptions = {}
): DomainHandoffArtifacts {
  const target = options.target ?? 'nextjs';
  const schemaOnly = Boolean(options.schemaOnly);
  const effectRuntime = options.effectRuntime !== false;
  const hasDomainImportPath = options.hasDomainImportPath ?? true;
  const resolvedPaths = resolveHandoffTargetPaths(target);
  const doNotEditPaths = schemaOnly
    ? ['teable/domain.bindings.json']
    : resolvedPaths.doNotEditPaths;

  const eventByName = new Map(ir.events.map((e) => [e.name, e] as const));
  const localPolicies = new Set(getReactiveRules(ir, true).policies.map((p) => p.name));
  const remoteWorkflows = ir.workflows.filter(
    (wf) => eventByName.get(wf.event)?.triggerKind !== 'domainEvent' && !localPolicies.has(wf.name)
  );

  const claimed = buildHandoffClaimedItems(ir, {
    target,
    schemaOnly,
    effectRuntime,
    domainDir: resolvedPaths.domainDir,
    apiDir: resolvedPaths.apiDir,
    hasBindings: Boolean(options.bindings),
    remoteWorkflows,
    hasDomainImportPath,
    reactiveRuntime: !schemaOnly && (effectRuntime || hasDomainImportPath),
    preflight: options.preflight,
  });

  const obligations = buildHandoffObligations(ir, {
    domainDir: resolvedPaths.domainDir,
    hasDomainImportPath,
    schemaOnly,
    effectRuntime,
    skippedWorkflows: options.skippedWorkflows ?? [],
    appId: options.appId,
    bindings: options.bindings,
    preflight: options.preflight,
  });

  const requiredCount = obligations.filter((o) => o.severity === 'required').length;
  const recommendedCount = obligations.filter((o) => o.severity === 'recommended').length;
  const infoCount = obligations.filter((o) => o.severity === 'info').length;

  const report: DomainHandoffReport = {
    modelName: ir.modelName,
    target,
    hasDomainImportPath,
    schemaOnly,
    silentFallbacksAllowed: false,
    requiredCount,
    recommendedCount,
    infoCount,
    doNotEditPaths,
    claimed,
    obligations,
  };

  return {
    report,
    handoffMd: renderHandoffMarkdown(report),
    handoffJson: JSON.stringify(report, null, 2),
  };
}

/**
 * Produces a compact, high-density structured contract summary for AI agents
 * so they can write app UI pages directly against generated `lib/domain/*`
 * signatures without inspecting generated files.
 */
export function emitDomainContractSummary(
  ir: CompiledDomainIR,
  options?: DomainContractSummaryOptions
): string {
  const queryMap = new Map(ir.queries.map((q) => [q.name, q] as const));
  const lines: string[] = [
    `# Domain Contract Summary: ${ir.modelName}`,
    '',
    'Key conventions:',
    '- Every `Query.aggregate` result is an ARRAY (`readonly { ... }[]`), NOT a scalar — index e.g. `const kpi = data.<alias>[0]`.',
    '- Every `use<Command>()` hook returns `{ execute(input), mutate(input), mutateAsync(input), isPending, error, data, reset }` (`<cmd>Action(input)` returns `Promise<DomainActionResult>`).',
    ...(ir.pages.length > 0 && ir.entities.length > 0
      ? [
          '- Declared `Teable.Page(...)` routes are already generated with interactive `<DomainWorkspacePage>` UI (nav tabs, KPI strip, Table/Kanban toggle, detail drawer, and command dialogs); only customize pages that need custom layouts.',
        ]
      : []),
    '',
  ];

  if (ir.pages.length > 0) {
    lines.push('## Pages (`lib/domain/pages.ts`, `lib/domain/react.ts`)');
    for (const page of ir.pages) {
      lines.push(...summarizePageContract(page, queryMap));
    }
    lines.push('');
  }

  lines.push(
    ...summarizeQuerySection(ir.queries),
    ...summarizeCommandSection(ir.commands),
    ...summarizeSagaSection(ir.sagas),
    ...summarizeExternalServiceSection(ir.externalServices),
    ...summarizeQueryLibrarySection(ir.queryLibrary),
    ...summarizeEntitySection(ir.entities),
    ...summarizeStoriesCoverageLines(ir, options)
  );

  const handoff = emitDomainHandoff(ir, options?.handoff);
  const actionable = handoff.report.obligations.filter((o) => o.severity !== 'info');
  if (actionable.length > 0) {
    lines.push('## L3 Agent Handoff (Non-Silent — see `teable/HANDOFF.md`)');
    for (const ob of actionable) {
      lines.push(`- **[${ob.severity.toUpperCase()}] ${ob.id}** (\`${ob.subject}\`): ${ob.prompt}`);
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd() + '\n';
}

export function emitAppContract(
  ir: CompiledDomainIR,
  bindings: DomainBindings,
  options?: StoryArtifactOptions
): AppContractArtifacts {
  const commandLines: string[] = [
    '// Generated by @teable/v2-domain. Do not edit manually.',
    '',
    'export type CommandTransport = {',
    '  patchRecord(tableId: string, recordId: string, fields: Record<string, unknown>): Promise<unknown>;',
    '  createRecord(tableId: string, fields: Record<string, unknown>): Promise<unknown>;',
    '};',
    '',
  ];

  for (const cmd of ir.commands) {
    const binding = bindings.entities[cmd.targetEntity];
    const tableId = binding?.tableId ?? '';
    const rejects = cmd.rejects.length > 0 ? cmd.rejects.join(' | ') : 'Error';
    commandLines.push(
      `export async function ${cmd.name}(transport: CommandTransport, input: Record<string, unknown>): Promise<{ ok: true } | { ok: false; error: ${JSON.stringify(rejects)} }> {`
    );
    if (cmd.kind === 'create') {
      commandLines.push(`  await transport.createRecord(${JSON.stringify(tableId)}, input);`);
    } else {
      commandLines.push(
        `  await transport.patchRecord(${JSON.stringify(tableId)}, String(input.id ?? ''), ${JSON.stringify(cmd.patch ?? {})});`
      );
    }
    commandLines.push('  return { ok: true };');
    commandLines.push('}', '');
  }

  const entityMeta = Object.fromEntries(
    ir.entities.map((e) => [
      e.name,
      {
        tableId: bindings.entities[e.name]?.tableId ?? null,
        writeMode: e.writeMode,
        primaryFieldName: e.primaryFieldName,
        fields: e.fields.map((f) => ({
          name: f.logicalName,
          fieldId: bindings.entities[e.name]?.fields[f.logicalName] ?? null,
          type: f.type,
          notNull: f.notNull,
          choices: f.choices,
        })),
      },
    ])
  );

  const exposedQueries = new Set(ir.api?.queries ?? ir.queries.map((q) => q.name));
  const exposedCommands = new Set(ir.api?.commands ?? ir.commands.map((c) => c.name));

  const mcpTools = [
    ...ir.queries
      .filter((q) => exposedQueries.has(q.name))
      .map((q) => ({
        name: `${ir.api?.name ?? ir.modelName}_${q.name}_query`,
        kind: 'read',
        tableId: bindings.entities[q.fromEntity]?.tableId ?? null,
        parameters: q.params,
      })),
    ...ir.commands
      .filter((c) => exposedCommands.has(c.name))
      .map((c) => ({
        name: `${ir.api?.name ?? ir.modelName}_${c.name}_send`,
        kind: 'write',
        targetEntity: c.targetEntity,
        tableId: bindings.entities[c.targetEntity]?.tableId ?? null,
        rejects: c.rejects,
      })),
  ];

  const stories = resolveStoriesArtifacts(ir, options);

  return {
    commandsTs: commandLines.join('\n'),
    entityMetaJson: JSON.stringify(entityMeta, null, 2),
    mcpToolsJson: JSON.stringify(mcpTools, null, 2),
    ...(stories
      ? { storiesMd: stories.storiesMd, storiesReportJson: stories.storiesReportJson }
      : {}),
  };
}
