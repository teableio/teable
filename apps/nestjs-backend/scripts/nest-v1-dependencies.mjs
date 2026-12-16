import { readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const baselineFile = 'community/apps/nestjs-backend/scripts/nest-v1-dependencies.baseline.json';
const backendRoots = ['community/apps/nestjs-backend/src', 'enterprise/backend-ee/src'];
const engineDirectories = [
  'features/record/',
  'features/field/',
  'features/view/',
  'features/table/',
  'features/calculation/',
  'features/selection/',
  'features/aggregation/',
  'features/undo-redo/',
  'features/reference/',
  'features/graph/',
  'features/table-domain/',
  'db-provider/',
];

// These exact sources remain in the former engine directories for host or V2 compatibility.
// A new source here needs review even when it has no Nest suffix or is named like a V2 adapter.
const retainedCommunitySources = new Set([
  'db-provider/aggregation-query/aggregation-function.abstract.ts',
  'db-provider/aggregation-query/aggregation-function.interface.ts',
  'db-provider/aggregation-query/aggregation-query.abstract.ts',
  'db-provider/aggregation-query/aggregation-query.interface.ts',
  'db-provider/aggregation-query/postgres/aggregation-function.postgres.ts',
  'db-provider/aggregation-query/postgres/aggregation-query.postgres.ts',
  'db-provider/aggregation-query/postgres/multiple-value/multiple-value-aggregation.adapter.ts',
  'db-provider/aggregation-query/postgres/single-value/single-value-aggregation.adapter.ts',
  'db-provider/base-query/abstract.ts',
  'db-provider/base-query/base-query.postgres.ts',
  'db-provider/create-database-column-query/create-database-column-field-visitor.interface.ts',
  'db-provider/create-database-column-query/create-database-column-field-visitor.postgres.ts',
  'db-provider/db.provider.interface.ts',
  'db-provider/db.provider.ts',
  'db-provider/drop-database-column-query/drop-database-column-field-visitor.interface.ts',
  'db-provider/drop-database-column-query/drop-database-column-field-visitor.postgres.ts',
  'db-provider/duplicate-table/abstract.ts',
  'db-provider/duplicate-table/duplicate-attachment-table-query.abstract.ts',
  'db-provider/duplicate-table/duplicate-attachment-table-query.postgres.ts',
  'db-provider/duplicate-table/duplicate-query.postgres.ts',
  'db-provider/filter-query/cell-value-filter.abstract.ts',
  'db-provider/filter-query/cell-value-filter.interface.ts',
  'db-provider/filter-query/filter-query.abstract.ts',
  'db-provider/filter-query/filter-query.interface.ts',
  'db-provider/filter-query/postgres/cell-value-filter/cell-value-filter.postgres.ts',
  'db-provider/filter-query/postgres/cell-value-filter/index.ts',
  'db-provider/filter-query/postgres/cell-value-filter/multiple-value/multiple-boolean-cell-value-filter.adapter.ts',
  'db-provider/filter-query/postgres/cell-value-filter/multiple-value/multiple-datetime-cell-value-filter.adapter.ts',
  'db-provider/filter-query/postgres/cell-value-filter/multiple-value/multiple-json-cell-value-filter.adapter.ts',
  'db-provider/filter-query/postgres/cell-value-filter/multiple-value/multiple-number-cell-value-filter.adapter.ts',
  'db-provider/filter-query/postgres/cell-value-filter/multiple-value/multiple-string-cell-value-filter.adapter.ts',
  'db-provider/filter-query/postgres/cell-value-filter/single-value/boolean-cell-value-filter.adapter.ts',
  'db-provider/filter-query/postgres/cell-value-filter/single-value/datetime-cell-value-filter.adapter.ts',
  'db-provider/filter-query/postgres/cell-value-filter/single-value/json-cell-value-filter.adapter.ts',
  'db-provider/filter-query/postgres/cell-value-filter/single-value/number-cell-value-filter.adapter.ts',
  'db-provider/filter-query/postgres/cell-value-filter/single-value/string-cell-value-filter.adapter.ts',
  'db-provider/filter-query/postgres/filter-query.postgres.ts',
  'db-provider/group-query/format-string.ts',
  'db-provider/group-query/group-query.abstract.ts',
  'db-provider/group-query/group-query.interface.ts',
  'db-provider/group-query/group-query.postgres.ts',
  'db-provider/integrity-query/abstract.ts',
  'db-provider/integrity-query/integrity-query.postgres.ts',
  'db-provider/postgres-fk-delete-action.ts',
  'db-provider/postgres.provider.ts',
  'db-provider/search-query/abstract.ts',
  'db-provider/search-query/date-search-range.util.ts',
  'db-provider/search-query/search-query.postgres.ts',
  'db-provider/search-query/types.ts',
  'db-provider/select-query/postgres/select-query.postgres.ts',
  'db-provider/select-query/select-query.abstract.ts',
  'db-provider/sort-query/function/sort-function.abstract.ts',
  'db-provider/sort-query/function/sort-function.interface.ts',
  'db-provider/sort-query/postgres/multiple-value/multiple-datetime-sort.adapter.ts',
  'db-provider/sort-query/postgres/multiple-value/multiple-json-sort.adapter.ts',
  'db-provider/sort-query/postgres/multiple-value/multiple-number-sort.adapter.ts',
  'db-provider/sort-query/postgres/single-value/date-sort.adapter.ts',
  'db-provider/sort-query/postgres/single-value/json-sort.adapter.ts',
  'db-provider/sort-query/postgres/single-value/string-sort.adapter.ts',
  'db-provider/sort-query/postgres/sort-query.function.ts',
  'db-provider/sort-query/postgres/sort-query.postgres.ts',
  'db-provider/sort-query/sort-query.abstract.ts',
  'db-provider/sort-query/sort-query.interface.ts',
  'db-provider/utils/datetime-format.util.ts',
  'db-provider/utils/default-datetime-parse-pattern.ts',
  'db-provider/utils/formula-param-metadata.util.ts',
  'db-provider/utils/formula-sql-helpers.util.ts',
  'features/aggregation/open-api/aggregation-open-api-controller-v2.module.ts',
  'features/aggregation/open-api/aggregation-open-api-v2.module.ts',
  'features/aggregation/open-api/aggregation-open-api-v2.service.ts',
  'features/aggregation/open-api/aggregation-open-api.controller.ts',
  'features/aggregation/open-api/aggregation-v2-result.mapper.ts',
  'features/aggregation/open-api/provision-ready-cache.ts',
  'features/field/constant.ts',
  'features/field/model/factory.ts',
  'features/field/model/field-base.ts',
  'features/field/model/field-dto/attachment-field.dto.ts',
  'features/field/model/field-dto/auto-number-field.dto.ts',
  'features/field/model/field-dto/button-field.dto.ts',
  'features/field/model/field-dto/checkbox-field.dto.ts',
  'features/field/model/field-dto/conditional-rollup-field.dto.ts',
  'features/field/model/field-dto/created-by-field.dto.ts',
  'features/field/model/field-dto/created-time-field.dto.ts',
  'features/field/model/field-dto/date-field.dto.ts',
  'features/field/model/field-dto/formula-field.dto.ts',
  'features/field/model/field-dto/last-modified-by-field.dto.ts',
  'features/field/model/field-dto/last-modified-time-field.dto.ts',
  'features/field/model/field-dto/link-field.dto.ts',
  'features/field/model/field-dto/long-text-field.dto.ts',
  'features/field/model/field-dto/multiple-select-field.dto.ts',
  'features/field/model/field-dto/number-field.dto.ts',
  'features/field/model/field-dto/rating-field.dto.ts',
  'features/field/model/field-dto/rollup-field.dto.ts',
  'features/field/model/field-dto/single-line-text-field.dto.ts',
  'features/field/model/field-dto/single-select-field.dto.ts',
  'features/field/model/field-dto/user-field.dto.ts',
  'features/field/model/read-stored-field.ts',
  'features/field/open-api/field-convert-preview-registrar-v2.service.ts',
  'features/field/open-api/field-dependency-read.service.ts',
  'features/field/open-api/field-open-api-controller-v2.module.ts',
  'features/field/open-api/field-open-api-v2.module.ts',
  'features/field/open-api/field-open-api-v2.service.ts',
  'features/field/open-api/field-open-api.controller.ts',
  'features/field/util.ts',
  'features/record/cross-base-link-access.field-operation.plugin.ts',
  'features/record/cross-base-link-access.plugin-registrar.ts',
  'features/record/cross-base-link-access.plugin-support.ts',
  'features/record/cross-base-link-access.record-write.plugin.ts',
  'features/record/cross-base-link-access.service.ts',
  'features/record/cross-base-link-access.table-operation.plugin.ts',
  'features/record/link-title-record-create-permission.plugin.ts',
  'features/record/open-api/access-token-take-limit.pipe.ts',
  'features/record/open-api/field-key.pipe.ts',
  'features/record/open-api/link-cell-value.util.ts',
  'features/record/open-api/record-filter-v2.mapper.ts',
  'features/record/open-api/record-history-read.module.ts',
  'features/record/open-api/record-history-read.service.ts',
  'features/record/open-api/record-open-api-controller-v2.module.ts',
  'features/record/open-api/record-open-api-v2.module.ts',
  'features/record/open-api/record-open-api-v2.service.ts',
  'features/record/open-api/record-open-api.controller.ts',
  'features/record/open-api/record-paste-preview-registrar.service.ts',
  'features/record/open-api/record-restore-native.service.ts',
  'features/record/open-api/record-restore.module.ts',
  'features/record/open-api/tql.pipe.ts',
  'features/record/open-api/upsert-permissions.ts',
  'features/record/query-builder/field-formatting-visitor.ts',
  'features/record/query-builder/field-select.type.ts',
  'features/record/query-builder/providers/pg-record-query-dialect.ts',
  'features/record/query-builder/sql-conversion.visitor.ts',
  'features/record/record-permission.service.ts',
  'features/record/share-view-scope.service.ts',
  'features/record/symmetric-field-permission.field-operation.plugin.ts',
  'features/record/user-name.listener.service.ts',
  'features/selection/raw-copy-content.ts',
  'features/selection/selection-controller-v2.module.ts',
  'features/selection/selection.controller.ts',
  'features/table/constant.ts',
  'features/table/guard/table-base-scope.guard.ts',
  'features/table/open-api/table-audit.constants.ts',
  'features/table/open-api/table-duplicate-preview-registrar.service.ts',
  'features/table/open-api/table-metadata-order.service.ts',
  'features/table/open-api/table-mutation-cache-invalidator.ts',
  'features/table/open-api/table-mutation-cache.module.ts',
  'features/table/open-api/table-open-api-controller-v2.module.ts',
  'features/table/open-api/table-open-api-v2.mapper.ts',
  'features/table/open-api/table-open-api-v2.module.ts',
  'features/table/open-api/table-open-api-v2.service.ts',
  'features/table/open-api/table-open-api.controller.ts',
  'features/table/open-api/table.pipe.helper.ts',
  'features/table/open-api/table.pipe.ts',
  'features/table/open-api/v2-table-mutation-cache-invalidator.service.ts',
  'features/table/table-duplicate-policy.service.ts',
  'features/table/table-move.module.ts',
  'features/table/table-move.service.ts',
  'features/table/table-permission.service.ts',
  'features/table/table-snapshot-read.module.ts',
  'features/table/table-snapshot-read.service.ts',
  'features/table/table.node-handler.ts',
  'features/table/table.trash-handler.ts',
  'features/undo-redo/open-api/finish-ready-undo.ts',
  'features/undo-redo/open-api/undo-redo-engine-preference.ts',
  'features/undo-redo/open-api/undo-redo-v2.module.ts',
  'features/undo-redo/open-api/undo-redo.controller.ts',
  'features/undo-redo/open-api/undo-redo.service.ts',
  'features/undo-redo/undo-redo-permission.ts',
  'features/view/constant.ts',
  'features/view/open-api/view-open-api-controller-v2.module.ts',
  'features/view/open-api/view-open-api-v2.module.ts',
  'features/view/open-api/view-open-api-v2.service.ts',
  'features/view/open-api/view-open-api.controller.ts',
  'features/view/view-share-config.ts',
]);
const retainedEnterpriseSources = new Set([
  'features/community/record/constant.ts',
  'features/community/record/record-permission.service.ts',
]);
// The retained SQL adapters share these types. Other exports from these files stay guarded.
const sharedHostContractTypes = new Map([
  [
    `${backendRoots[0]}/features/record/query-builder/record-query-builder.interface.ts`,
    new Set([
      'IRecordQueryAggregateContext',
      'IRecordQueryFilterContext',
      'IRecordQueryGroupContext',
      'IRecordQuerySortContext',
      'IRecordSelectionMap',
    ]),
  ],
  [
    `${backendRoots[0]}/features/record/query-builder/record-query-dialect.interface.ts`,
    new Set(['IRecordQueryDialectProvider']),
  ],
]);
const injectionHelpers = new Set([
  'IRecordQueryBuilder',
  'InjectRecordQueryBuilder',
  'InjectAggregationService',
  'AGGREGATION_SERVICE_SYMBOL',
  'RECORD_QUERY_BUILDER_SYMBOL',
  'IAggregationService',
  'InjectRecordQueryDialect',
  'RECORD_QUERY_DIALECT_SYMBOL',
  'RecordQueryDialectProvider',
]);
const portable = (path) => path.replaceAll('\\', '/');
const typeScriptSource = /\.[cm]?tsx?$/;
const runtimeSource = /\.[cm]?[jt]sx?$/;

// Deleted implementation locations stay retired even if added to a retained inventory.
const retiredEngineLocations = [
  /^features\/(?:calculation|graph|reference|table-domain)\//,
  /^features\/field\/(?:field-calculate|field-duplicate)\//,
  /^features\/record\/(?:computed|record-modify)\//,
  /^features\/undo-redo\/(?:operations|stack)\//,
  /^features\/view\/model\//,
  /^features\/(aggregation|field|record|table|view)\/\1\.(?:module|service)$/,
  /^features\/(aggregation|field|record|table|view)\/open-api\/\1-open-api\.(?:module|service)$/,
  /^features\/aggregation\/(?:index|aggregation\.service\.(?:interface|provider|symbol))$/,
  /^features\/field\/(?:fields-utils|restore-field-record-values)$/,
  /^features\/record\/(?:record-query\.service|paste-link-cell-value|select-paste-cell-value|type|typecast\.validate)$/,
  /^features\/view\/(?:utils\/derive-frozen-fields|view-data-safety-limit\.service)$/,
  /^features\/record\/open-api\/(?:record-restore(?:-v1-compatibility)?\.service|record-undo-redo-service)$/,
  /^features\/record\/query-builder\/(?:index|field-(?:cte|select)-visitor|record-query-builder\.(?:manager|module|provider|service|symbol|util))$/,
  /^features\/base\/base-import\.service$/,
  /^features\/(?:selection\/selection|table\/table-duplicate)\.service$/,
  /^db-provider\/(?:(?:create-database-column-query|drop-database-column-query|select-query)\/index|search-query\/get-offset)$/,
  /^tracing\/decorators\/v1-engine$/,
];

function isV2(path) {
  const parts = path.split('/');
  return parts.includes('v2') || /(?:^|[-.])v2(?:[-.]|$)/.test(parts.at(-1));
}

function classifyEngineSource(path) {
  for (const root of backendRoots) {
    if (!path.startsWith(`${root}/`)) continue;
    const local = path.slice(root.length + 1);
    const engineLocal = local.replace(/^features\/(?:community|override)\//, 'features/');
    const stem = engineLocal.replace(runtimeSource, '');
    if (retiredEngineLocations.some((pattern) => pattern.test(stem))) return 'retired';
    if (!engineDirectories.some((prefix) => engineLocal.startsWith(prefix))) return;
    if (sharedHostContractTypes.has(path)) return 'legacy-contract';

    const retained =
      root === backendRoots[0] ? retainedCommunitySources : retainedEnterpriseSources;
    if (retained.has(local)) return;
    return 'retired';
  }
}

function assertEngineRemoved(root, files) {
  const restored = [];
  for (const file of files) {
    const path = portable(relative(root, file));
    if (classifyEngineSource(path) === 'retired') restored.push(path);
  }
  if (restored.length) {
    throw new Error(restored.map((path) => `RETIRED v1 engine source: ${path}`).join('\n'));
  }
}

function productionFiles(root) {
  const result = [];
  for (const backend of backendRoots) {
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') {
          continue;
        }
        const path = resolve(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (
          runtimeSource.test(entry.name) &&
          !/\.(?:spec|test|d)\.[cm]?[jt]sx?$/.test(entry.name)
        ) {
          result.push(path);
        }
      }
    };
    // Missing source roots are an error, never a vacuous successful scan.
    walk(resolve(root, backend));
  }
  return result.sort();
}

/** Build a bounded symbol graph: never load Nest, Prisma, v2 packages or node_modules. */
export function collectDependencies(root) {
  return collectDependencyEdges(resolve(root));
}

function collectDependencyEdges(root, { assertRemoved = false } = {}) {
  const productionSources = productionFiles(root);
  if (assertRemoved) assertEngineRemoved(root, productionSources);
  const files = productionSources.filter((file) => typeScriptSource.test(file));
  const sourceSet = new Set(files);
  const options = {
    noResolve: true,
    noLib: true,
    types: [],
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    experimentalDecorators: true,
  };
  const host = ts.createCompilerHost(options);
  const originalGetSource = host.getSourceFile.bind(host);
  host.getSourceFile = (file, version) =>
    sourceSet.has(file) ? originalGetSource(file, version) : undefined;
  const moduleOptions = backendRoots.map((backend) => {
    const configPath = resolve(root, backend, '../tsconfig.json');
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath));
    const invalidOptions = parsed.errors.filter((error) => error.code !== 18003);
    if (invalidOptions.length) throw new Error(`Invalid compiler options: ${configPath}`);
    return parsed.options;
  });
  const caches = moduleOptions.map((options) =>
    ts.createModuleResolutionCache(root, (path) => path, options)
  );
  const resolveBackendModule = (name, containingFile) => {
    const index = containingFile.startsWith(resolve(root, backendRoots[1])) ? 1 : 0;
    const module = ts.resolveModuleName(
      name,
      containingFile,
      moduleOptions[index],
      ts.sys,
      caches[index]
    ).resolvedModule;
    return module && sourceSet.has(module.resolvedFileName) ? module : undefined;
  };
  host.resolveModuleNames = (names, containingFile) =>
    names.map((name) => resolveBackendModule(name, containingFile));
  const program = ts.createProgram(files, options, host);
  const syntaxErrors = program.getSyntacticDiagnostics();
  if (syntaxErrors.length) {
    throw new Error(ts.formatDiagnosticsWithColorAndContext(syntaxErrors, host));
  }
  const checker = program.getTypeChecker();
  const dependencyMap = new Map();
  const symbolTargets = new Map();

  const unalias = (symbol) =>
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

  function targets(value, seen = new Set()) {
    const symbol = resolveValue(value);
    if (!symbol || seen.has(symbol)) return [];
    if (symbolTargets.has(symbol)) return symbolTargets.get(symbol);
    seen.add(symbol);
    const result = [];
    for (const declaration of symbol.declarations ?? []) {
      if (ts.isSourceFile(declaration)) continue;
      const target = portable(relative(root, declaration.getSourceFile().fileName));
      const name =
        ts.isClassDeclaration(declaration) && declaration.name
          ? declaration.name.text
          : symbol.getName();
      const classification = classifyEngineSource(target);
      if (classification === 'legacy-contract') {
        const sharedType =
          sharedHostContractTypes.get(target).has(name) &&
          (ts.isInterfaceDeclaration(declaration) || ts.isTypeAliasDeclaration(declaration));
        if (sharedType) continue;
      }
      if (classification) {
        const service = /(?:Service|Module)$/.test(name) || injectionHelpers.has(name);
        result.push({ target, symbol: name, service });
      } else if (ts.isClassDeclaration(declaration)) {
        // EE wrappers retain their v1 identity through inheritance.
        for (const clause of declaration.heritageClauses ?? []) {
          if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
          for (const base of clause.types) {
            if (
              targets(checker.getSymbolAtLocation(base.expression), seen).some(
                (item) => item.service
              )
            ) {
              result.push({ target, symbol: name, service: true });
            }
          }
        }
      }
    }
    symbolTargets.set(symbol, result);
    return result;
  }

  function record(source, symbol, kind, owner = '') {
    const declarations = targets(symbol);
    if (!declarations.length) return;
    const scope = isV2(source)
      ? 'v2-host'
      : classifyEngineSource(source) !== 'retired'
        ? 'external-consumer'
        : undefined;
    if (!scope) return;
    for (const target of declarations) {
      if (source === target.target) continue;
      const edge = { scope, source, target: target.target, symbol: target.symbol, kind, owner };
      dependencyMap.set(JSON.stringify(edge), edge);
    }
  }

  function moduleSymbols(source, node, kind) {
    let symbol = unalias(checker.getSymbolAtLocation(node));
    if (!symbol && ts.isStringLiteralLike(node)) {
      const module = resolveBackendModule(node.text, node.getSourceFile().fileName);
      const file = module && program.getSourceFile(module.resolvedFileName);
      if (file) symbol = checker.getSymbolAtLocation(file);
    }
    if (!symbol) return;
    for (const member of checker.getExportsOfModule(symbol)) record(source, member, kind);
  }

  const requireModule = (node) =>
    node &&
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'require' &&
    !checker.getSymbolAtLocation(node.expression) &&
    node.arguments.length === 1 &&
    ts.isStringLiteralLike(node.arguments[0])
      ? node.arguments[0]
      : undefined;

  function moduleMember(node, name) {
    const module = resolveBackendModule(node.text, node.getSourceFile().fileName);
    const file = module && program.getSourceFile(module.resolvedFileName);
    const symbol = file && checker.getSymbolAtLocation(file);
    return symbol && checker.getExportsOfModule(symbol).find((member) => member.getName() === name);
  }

  /** Follow CommonJS require destructuring, which produces variable symbols, not class aliases. */
  function resolveValue(symbol) {
    symbol = unalias(symbol);
    for (const declaration of symbol?.declarations ?? []) {
      if (
        ts.isBindingElement(declaration) &&
        ts.isObjectBindingPattern(declaration.parent) &&
        !declaration.dotDotDotToken
      ) {
        const variable = declaration.parent.parent;
        const module = ts.isVariableDeclaration(variable) && requireModule(variable.initializer);
        if (module) {
          const name = (declaration.propertyName ?? declaration.name).getText();
          return moduleMember(module, name) ?? symbol;
        }
      }
      if (
        ts.isVariableDeclaration(declaration) &&
        ts.isIdentifier(declaration.name) &&
        declaration.initializer
      ) {
        const initializer = declaration.initializer;
        const module =
          (ts.isPropertyAccessExpression(initializer) && requireModule(initializer.expression)) ||
          (ts.isElementAccessExpression(initializer) &&
            ts.isStringLiteralLike(initializer.argumentExpression) &&
            requireModule(initializer.expression));
        if (module) {
          const name = ts.isPropertyAccessExpression(initializer)
            ? initializer.name.text
            : initializer.argumentExpression.text;
          return moduleMember(module, name) ?? symbol;
        }
      }
    }
    return symbol;
  }

  function referencedSymbol(node) {
    const symbol = checker.getSymbolAtLocation(node);
    if (symbol) return symbol;
    const access = ts.isPropertyAccessExpression(node)
      ? node
      : ts.isIdentifier(node) &&
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name === node
        ? node.parent
        : undefined;
    if (!access || !ts.isIdentifier(access.expression)) return undefined;
    const receiver = checker.getSymbolAtLocation(access.expression);
    for (const declaration of receiver?.declarations ?? []) {
      const module =
        ts.isVariableDeclaration(declaration) && requireModule(declaration.initializer);
      if (module) return moduleMember(module, access.name.text);
    }
  }

  function registrationOwner(node) {
    const role = node.name.text;
    for (let current = node.parent; current; current = current.parent) {
      if (
        ts.isClassDeclaration(current) ||
        ts.isVariableDeclaration(current) ||
        ts.isFunctionDeclaration(current)
      ) {
        return `${current.name?.getText() ?? '<anonymous>'}:${role}`;
      }
    }
    return `<module>:${role}`;
  }

  for (const file of program.getSourceFiles()) {
    const source = portable(relative(root, file.fileName));
    for (const statement of file.statements) {
      if (ts.isImportDeclaration(statement)) {
        const clause = statement.importClause;
        if (clause?.name) record(source, checker.getSymbolAtLocation(clause.name), 'import');
        const bindings = clause?.namedBindings;
        if (bindings && ts.isNamedImports(bindings)) {
          for (const binding of bindings.elements)
            record(source, checker.getSymbolAtLocation(binding.name), 'import');
        } else if (!clause || (bindings && ts.isNamespaceImport(bindings))) {
          moduleSymbols(source, statement.moduleSpecifier, 'import');
        }
      } else if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          const module = requireModule(declaration.initializer);
          if (module && ts.isObjectBindingPattern(declaration.name)) {
            for (const element of declaration.name.elements) {
              if (element.dotDotDotToken) continue;
              const name = (element.propertyName ?? element.name).getText();
              const member = moduleMember(module, name);
              if (member) record(source, member, 'import');
            }
          } else if (module && ts.isIdentifier(declaration.name)) {
            moduleSymbols(source, module, 'import');
          }
        }
      } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
        const exports = statement.exportClause;
        if (exports && ts.isNamedExports(exports)) {
          for (const binding of exports.elements)
            record(source, checker.getSymbolAtLocation(binding.name), 'export');
        } else {
          moduleSymbols(source, statement.moduleSpecifier, 'export');
        }
      }
    }
    const visit = (node) => {
      if (
        ts.isConstructorDeclaration(node) ||
        (ts.isPropertyDeclaration(node) && ts.getDecorators(node)?.length)
      ) {
        const property = ts.isPropertyDeclaration(node);
        const owner = node.parent.name?.getText(file) ?? '<anonymous>';
        for (const input of property ? [node] : node.parameters) {
          const kind = property ? 'property-injection' : 'injection';
          const inspect = (child) => {
            if (ts.isIdentifier(child)) record(source, referencedSymbol(child), kind, owner);
            ts.forEachChild(child, inspect);
          };
          // Types and decorators cover @Inject(token), namespace and property injection.
          inspect(input);
          if (input.type) {
            const type = checker.getTypeFromTypeNode(input.type);
            for (const part of type.isUnion() ? type.types : [type]) {
              record(source, part.getSymbol(), kind, owner);
            }
          }
        }
      } else if (ts.isImportEqualsDeclaration(node)) {
        if (ts.isExternalModuleReference(node.moduleReference)) {
          moduleSymbols(source, node.moduleReference.expression, 'import');
        } else {
          record(source, checker.getSymbolAtLocation(node.name), 'import');
        }
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        if (node.qualifier) record(source, checker.getSymbolAtLocation(node.qualifier), 'import');
        else moduleSymbols(source, node.argument.literal, 'import');
      } else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (requireModule(node) &&
            !(ts.isVariableDeclaration(node.parent) && node.parent.initializer === node))) &&
        node.arguments.length === 1 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        moduleSymbols(source, node.arguments[0], 'import');
      } else if (
        (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
        ['providers', 'imports', 'exports', 'useClass', 'useExisting', 'inject'].includes(
          node.name.text
        )
      ) {
        const seen = new Set();
        const inspect = (child) => {
          if (ts.isIdentifier(child)) {
            const symbol = referencedSymbol(child);
            record(source, symbol, 'provider', registrationOwner(node));
            if (symbol && !seen.has(symbol)) {
              seen.add(symbol);
              for (const declaration of symbol.declarations ?? []) {
                if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
                  inspect(declaration.initializer);
                }
              }
            }
          }
          ts.forEachChild(child, inspect);
        };
        if (ts.isShorthandPropertyAssignment(node)) {
          const symbol = checker.getShorthandAssignmentValueSymbol(node);
          for (const declaration of symbol?.declarations ?? []) {
            if (ts.isVariableDeclaration(declaration) && declaration.initializer)
              inspect(declaration.initializer);
          }
        } else {
          inspect(node.initializer);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return [...dependencyMap.values()].sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b), 'en')
  );
}

export function checkDependencies(root) {
  root = resolve(root);
  const baseline = JSON.parse(readFileSync(resolve(root, baselineFile), 'utf8'));
  if (!Array.isArray(baseline) || baseline.length > 0) {
    throw new Error('The retired v1 dependency baseline must stay empty.');
  }
  const actual = collectDependencyEdges(root, { assertRemoved: true });
  if (actual.length) {
    throw new Error(
      actual
        .map(
          ({ scope, source, target, symbol, kind, owner }) =>
            `NEW v1 dependency: ${scope}: ${source} -> ${target}#${symbol} (${kind}${owner ? `:${owner}` : ''})`
        )
        .join('\n')
    );
  }
  return actual;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const args = process.argv.slice(2);
    const report = args[0] === '--report' && args.length === 1;
    const rootArg = args[0] === '--root' && args.length === 2 ? args[1] : undefined;
    if (args.length && !report && !rootArg)
      throw new Error('Usage: node scripts/nest-v1-dependencies.mjs [--report | --root PATH]');
    const root = rootArg ? resolve(rootArg) : repositoryRoot;
    const edges = report ? collectDependencies(root) : checkDependencies(root);
    console.log(
      report
        ? JSON.stringify(edges, null, 2)
        : 'Nest v1 engine remains retired: no restored sources or dependencies.'
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
