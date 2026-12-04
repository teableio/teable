import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { DomainDiagnostic } from './core/types';

export type CachedDomainTypechecker = {
  checkSource(filePath: string, sourceText: string): ReadonlyArray<DomainDiagnostic>;
  checkFile(absPath: string): ReadonlyArray<DomainDiagnostic>;
  checkFiles(
    files: ReadonlyArray<{ readonly filePath: string; readonly sourceText: string }>,
    entryPaths?: ReadonlyArray<string>
  ): ReadonlyArray<DomainDiagnostic>;
  evictFiles(filePaths: ReadonlyArray<string>): void;
  dispose(): void;
};

function resolveDefaultPkgRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidate = resolve(here, '..');
  if (existsSync(resolve(candidate, 'tsconfig.json'))) {
    return candidate;
  }
  return process.cwd();
}

function buildDomainCompilerOptions(rootDir: string): ts.CompilerOptions {
  const readCfg = ts.readConfigFile(resolve(rootDir, 'tsconfig.json'), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(readCfg.config, ts.sys, rootDir);
  const paths: Record<string, string[]> = {
    ...parsed.options.paths,
    '@teable/v2-domain/core': [resolve(rootDir, 'src/core/index.ts')],
    '@teable/v2-domain': [resolve(rootDir, 'src/index.ts')],
  };
  const effectDistDtsDir = resolve(rootDir, 'node_modules/effect/dist/dts');
  const effectDistDir = resolve(rootDir, 'node_modules/effect/dist');
  const resolvedEffectDtsDir = existsSync(resolve(effectDistDtsDir, 'index.d.ts'))
    ? effectDistDtsDir
    : existsSync(resolve(effectDistDir, 'index.d.ts'))
      ? effectDistDir
      : undefined;
  if (resolvedEffectDtsDir) {
    paths.effect = [resolve(resolvedEffectDtsDir, 'index.d.ts')];
    paths['effect/*'] = [resolve(resolvedEffectDtsDir, '*.d.ts')];
  }
  return {
    ...parsed.options,
    noEmit: true,
    skipLibCheck: true,
    composite: false,
    incremental: false,
    rootDir: undefined,
    paths,
  };
}

function formatTsMessageWithHints(code: number, baseMsg: string): string {
  if (code === 7022) {
    return `${baseMsg} (Hint: break circular Entity/rollup references by declaring ParentBase = Teable.Entity(...) first, then Child = Teable.Entity(..., { parent: Teable.ref(ParentBase) }), then Parent = ParentBase.computed((f, e) => ({ ... })).)`;
  }
  if (code === 2339) {
    if (/Property 'is' does not exist on type '.*?(?:FieldRef|LogicalViewFieldRef)/.test(baseMsg)) {
      return `${baseMsg} (Hint: use '.eq(...)' on field refs in callbacks — 'is' is only the string operator inside object filters like { field, operator: 'is', value }.)`;
    }
    if (
      /Property 'isNot' does not exist on type '.*?(?:FieldRef|LogicalViewFieldRef)/.test(baseMsg)
    ) {
      return `${baseMsg} (Hint: use '.neq(...)' on field refs in callbacks — 'isNot' is only the string operator inside object filters like { field, operator: 'isNot', value }.)`;
    }
    if (/Property '(?:and|or)' does not exist on type 'QueryPredicateIR'/.test(baseMsg)) {
      return `${baseMsg} (Hint: predicates are plain QueryPredicateIR objects without '.and()' / '.or()' chaining; combine conditions in an array [...] for AND, or use { conjunction: 'and' | 'or', filterSet: [...] } for nested AND/OR filters.)`;
    }
    const formulaMethodMatch = baseMsg.match(
      /^Property '([^']+)' does not exist on type '\{ readonly if:.*FormulaCondition/
    );
    if (formulaMethodMatch) {
      return `${baseMsg} (Hint: Teable.Formula (fn) only provides core helpers (if, and, or, not, eq, neq, gt, gte, lt, lte, add, sub, mul, div, round, abs, min, max, concat, lower, upper, len, coalesce, isEmpty, isNotEmpty) — there is no Teable.Formula.${formulaMethodMatch[1]}. For date/time and other Teable functions, use Teable.expr<number>\`DATETIME_DIFF(\${f.end}, \${f.start}, 'day')\` (argument order: end, start, unit; or NOW() / DATE_ADD / DATETIME_FORMAT).)`;
    }
    const fieldDateMethodMatch = baseMsg.match(
      /^Property '(dateDiff|datetimeDiff|diff|daysBetween|dateAdd|addDays|subDays|formatDate)' does not exist on type 'FieldRef</i
    );
    if (fieldDateMethodMatch) {
      return `${baseMsg} (Hint: FieldRef has no '${fieldDateMethodMatch[1]}' method; use Teable.expr<number>\`DATETIME_DIFF(\${f.end}, \${f.start}, 'day')\` (or DATE_ADD / DATETIME_FORMAT) inside .computed((f) => ...).)`;
    }
  }
  return baseMsg;
}

function formatTsDiagnostics(
  diagnostics: ReadonlyArray<ts.Diagnostic>,
  normTarget: string
): ReadonlyArray<DomainDiagnostic> {
  return diagnostics
    .filter((d) => !d.file || resolve(d.file.fileName) === normTarget)
    .map((d) => {
      const pos =
        d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
      const loc = pos ? `${normTarget}:${pos.line + 1}:${pos.character + 1}` : normTarget;
      const baseMsg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
      return {
        code: `TS${d.code}`,
        path: loc,
        message: formatTsMessageWithHints(d.code, baseMsg),
      };
    });
}

/** Creates a reusable TypeScript LanguageService checker backed by a shared DocumentRegistry. */
export function createCachedDomainTypechecker(pkgRoot?: string): CachedDomainTypechecker {
  const rootDir = resolve(pkgRoot ?? resolveDefaultPkgRoot());
  const options = buildDomainCompilerOptions(rootDir);
  const trackedFiles = new Map<string, { version: number; text: string }>();

  const hasVirtualPrefix = (dirName: string): boolean => {
    const norm = resolve(dirName);
    const prefix = norm.endsWith('/') ? norm : `${norm}/`;
    for (const key of trackedFiles.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => [...trackedFiles.keys()],
    getScriptVersion: (fileName) => String(trackedFiles.get(resolve(fileName))?.version ?? 0),
    getScriptSnapshot: (fileName) => {
      const norm = resolve(fileName);
      const entry = trackedFiles.get(norm);
      if (entry) return ts.ScriptSnapshot.fromString(entry.text);
      const disk = ts.sys.readFile(fileName);
      return disk !== undefined ? ts.ScriptSnapshot.fromString(disk) : undefined;
    },
    getCurrentDirectory: () => rootDir,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
    fileExists: (fileName) => trackedFiles.has(resolve(fileName)) || ts.sys.fileExists(fileName),
    readFile: (fileName) => trackedFiles.get(resolve(fileName))?.text ?? ts.sys.readFile(fileName),
    readDirectory: ts.sys.readDirectory,
    directoryExists: (dirName) =>
      hasVirtualPrefix(dirName) || Boolean(ts.sys.directoryExists?.(dirName)),
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
  };

  const registry = ts.createDocumentRegistry(ts.sys.useCaseSensitiveFileNames, rootDir);
  const service = ts.createLanguageService(host, registry);

  const checkSource = (filePath: string, sourceText: string): ReadonlyArray<DomainDiagnostic> => {
    const normTarget = resolve(filePath);
    const prev = trackedFiles.get(normTarget);
    trackedFiles.set(normTarget, { version: (prev?.version ?? 0) + 1, text: sourceText });
    const diags = [
      ...service.getSyntacticDiagnostics(normTarget),
      ...service.getSemanticDiagnostics(normTarget),
    ];
    return formatTsDiagnostics(diags, normTarget);
  };

  const checkFiles = (
    files: ReadonlyArray<{ readonly filePath: string; readonly sourceText: string }>,
    entryPaths?: ReadonlyArray<string>
  ): ReadonlyArray<DomainDiagnostic> => {
    const targets: string[] = [];
    for (const file of files) {
      const norm = resolve(file.filePath);
      const prev = trackedFiles.get(norm);
      trackedFiles.set(norm, { version: (prev?.version ?? 0) + 1, text: file.sourceText });
      targets.push(norm);
    }
    const inspectTargets = (entryPaths ?? targets).map((p) => resolve(p));
    const allDiags: DomainDiagnostic[] = [];
    for (const normTarget of inspectTargets) {
      const diags = [
        ...service.getSyntacticDiagnostics(normTarget),
        ...service.getSemanticDiagnostics(normTarget),
      ];
      allDiags.push(...formatTsDiagnostics(diags, normTarget));
    }
    return allDiags;
  };

  const evictFiles = (filePaths: ReadonlyArray<string>): void => {
    for (const filePath of filePaths) {
      trackedFiles.delete(resolve(filePath));
    }
  };

  return {
    checkSource,
    checkFile: (absPath: string) => checkSource(absPath, readFileSync(resolve(absPath), 'utf8')),
    checkFiles,
    evictFiles,
    dispose: () => service.dispose(),
  };
}
