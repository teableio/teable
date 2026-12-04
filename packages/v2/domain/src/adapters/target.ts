import type { DeclarativeStoriesSummary, StoriesReport } from '../core/story-bdd';
import type { CompiledDomainIR, DomainBindings } from '../core/types';
import { nextjsTargetAdapter } from './nextjs';
import { standaloneTargetAdapter } from './standalone';
import { tanstackTargetAdapter } from './tanstack';

export type GeneratedFile = {
  readonly path: string;
  readonly content: string;
};

export type DomainTargetGenerateOptions = {
  readonly bindings?: DomainBindings;
  readonly includePageStubs?: boolean;
  /** Emit Effect + TanStack Query + schema-driven UI runtime (`lib/domain/effects.ts`, `lib/domain/react.ts` & `lib/domain/ui.tsx`). Defaults to true. */
  readonly effectRuntime?: boolean;
  /** Optional import path to user domain model module so `DomainAppLayer` binds `createDomainModelEngine(model)` into `DomainModelHooksService`. */
  readonly domainImportPath?: string;
  /** Optional pre-run story verification summary for `teable/STORIES.md` and `teable/stories.report.json`. */
  readonly storiesSummary?: DeclarativeStoriesSummary;
  /** Optional pre-built structured stories report. */
  readonly storiesReport?: StoriesReport;
  /** Opt in to Next.js `unstable_cache` (60s revalidate) on public non-policy queries. Defaults to false so external writes render live immediately. */
  readonly enableNextCache?: boolean;
};

export type IDomainTargetAdapter = {
  readonly name: string;
  readonly description: string;
  generate(
    ir: CompiledDomainIR,
    options?: DomainTargetGenerateOptions
  ): ReadonlyArray<GeneratedFile>;
};

export type BuiltInDomainTarget = 'nextjs' | 'tanstack' | 'standalone';

const adapterRegistry = new Map<string, IDomainTargetAdapter>([
  [nextjsTargetAdapter.name, nextjsTargetAdapter],
  [tanstackTargetAdapter.name, tanstackTargetAdapter],
  [standaloneTargetAdapter.name, standaloneTargetAdapter],
]);

export function registerDomainTargetAdapter(adapter: IDomainTargetAdapter): void {
  adapterRegistry.set(adapter.name, adapter);
}

export function getDomainTargetAdapter(name: string): IDomainTargetAdapter | undefined {
  return adapterRegistry.get(name);
}

export function listDomainTargetAdapters(): ReadonlyArray<IDomainTargetAdapter> {
  return Array.from(adapterRegistry.values());
}

export function generateTargetArtifacts(
  target: string,
  ir: CompiledDomainIR,
  options: DomainTargetGenerateOptions = {}
): ReadonlyArray<GeneratedFile> {
  const adapter = adapterRegistry.get(target);
  if (!adapter) {
    const available = Array.from(adapterRegistry.keys()).join(', ');
    throw new Error(`Unknown domain target adapter '${target}'. Available targets: [${available}]`);
  }
  return adapter.generate(ir, options);
}
