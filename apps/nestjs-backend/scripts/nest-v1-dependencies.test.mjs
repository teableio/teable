import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDependencies, collectDependencies } from './nest-v1-dependencies.mjs';

const script = fileURLToPath(new URL('./nest-v1-dependencies.mjs', import.meta.url));
const baseline = 'community/apps/nestjs-backend/scripts/nest-v1-dependencies.baseline.json';
const ce = 'community/apps/nestjs-backend/src';
const ee = 'enterprise/backend-ee/src';
const service = `${ce}/features/record/record.service.ts`;

function fixture(t, { legacySources = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nest-v1-baseline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, content) => {
    const path = resolve(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  for (const backend of [ce, ee]) {
    mkdirSync(join(root, backend), { recursive: true });
    write(
      `${backend}/../tsconfig.json`,
      JSON.stringify({
        compilerOptions: {
          module: 'ESNext',
          moduleResolution: 'bundler',
          experimentalDecorators: true,
          paths: { '@teable/backend/*': ['../../community/apps/nestjs-backend/src/*'] },
        },
      })
    );
  }
  if (legacySources) {
    write(service, 'export class RecordService { read() {} }');
    write(`${ce}/features/field/field.service.ts`, 'export class FieldService {}');
  }
  write(`${ce}/features/auth/permission.service.ts`, 'export class PermissionService {}');
  return { root, write };
}

const edge = (
  source,
  kind = 'import',
  owner = '',
  target = service,
  symbol = 'RecordService',
  scope = 'external-consumer'
) => ({ scope, source, target, symbol, kind, owner });
const byKey = (edges) =>
  [...edges].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

test('resolves aliased imports through barrels and EE path mappings to actual declarations', (t) => {
  const f = fixture(t);
  f.write(
    `${ce}/bridge.ts`,
    "export { RecordService as Legacy } from './features/record/record.service';"
  );
  const consumer = `${ee}/features/comment/consumer.ts`;
  f.write(
    consumer,
    `
    import type { Legacy as Renamed } from '@teable/backend/bridge';
    export class Consumer { constructor(private readonly records: Renamed) {} }
  `
  );
  const actual = collectDependencies(f.root);
  assert.deepEqual(
    actual.filter((item) => item.source === consumer),
    [edge(consumer), edge(consumer, 'injection', 'Consumer')]
  );
  assert.ok(
    actual.some(
      (item) =>
        item.source === `${ce}/bridge.ts` && item.kind === 'export' && item.target === service
    )
  );
});

test('recognizes import-equals, dynamic import, require, export-all and TS import types', (t) => {
  const f = fixture(t);
  const consumer = `${ce}/features/task/runtime.ts`;
  for (const source of [
    "import Legacy = require('../record/record.service');",
    "const legacy = require('../record/record.service');",
    "const legacy = import('../record/record.service');",
    "type Legacy = import('../record/record.service').RecordService;",
  ]) {
    f.write(consumer, source);
    assert.deepEqual(collectDependencies(f.root), [edge(consumer)], source);
  }
  f.write(consumer, "export * from '../record/record.service';");
  assert.deepEqual(collectDependencies(f.root), [edge(consumer, 'export')]);
});

test('records a default import without importing unrelated named exports', (t) => {
  const f = fixture(t);
  f.write(service, 'export default class RecordService {} export class OtherService {}');
  const consumer = `${ce}/features/task/default.ts`;
  f.write(consumer, "import Legacy from '../record/record.service';");
  assert.deepEqual(collectDependencies(f.root), [edge(consumer)]);
});

test('detects namespace, token/property injection and provider registration separately', (t) => {
  const f = fixture(t);
  const consumer = `${ce}/features/v2/consumer.ts`;
  f.write(
    consumer,
    `
    import * as Legacy from '../record/record.service';
    declare function Inject(token: unknown): PropertyDecorator;
    export class Consumer {
      @Inject(Legacy.RecordService) records!: Legacy.RecordService;
      constructor(records: Legacy.RecordService) {}
    }
    export const config = { providers: [Legacy.RecordService] };
  `
  );
  assert.deepEqual(
    byKey(collectDependencies(f.root)),
    byKey([
      edge(consumer, 'import', '', service, 'RecordService', 'v2-host'),
      edge(consumer, 'injection', 'Consumer', service, 'RecordService', 'v2-host'),
      edge(consumer, 'property-injection', 'Consumer', service, 'RecordService', 'v2-host'),
      edge(consumer, 'provider', 'config:providers', service, 'RecordService', 'v2-host'),
    ])
  );
});

test('a factory inject list adds a provider edge alongside its import', (t) => {
  const f = fixture(t);
  const consumer = `${ce}/features/task/factory.ts`;
  const imported = "import { RecordService } from '../record/record.service';";
  f.write(consumer, imported);
  const baseline = collectDependencies(f.root);
  f.write(
    consumer,
    `${imported}\nexport const factory = { provide: 'worker', inject: [RecordService], useFactory: (records) => records };`
  );
  assert.deepEqual(
    byKey(collectDependencies(f.root)),
    byKey([...baseline, edge(consumer, 'provider', 'factory:inject')])
  );
});

test('two Module decorators in the same file have distinct provider owners', (t) => {
  const f = fixture(t);
  const consumer = `${ce}/features/task/modules.ts`;
  const first =
    "import { RecordService } from '../record/record.service'; @Module({ providers: [RecordService] }) export class First {}";
  f.write(consumer, first);
  const baseline = collectDependencies(f.root);
  f.write(consumer, `${first}\n@Module({ providers: [RecordService] }) export class Second {}`);
  assert.deepEqual(
    byKey(collectDependencies(f.root)),
    byKey([...baseline, edge(consumer, 'provider', 'Second:providers')])
  );
});

test('CommonJS destructuring retains constructor injection identity', (t) => {
  const f = fixture(t);
  const consumer = `${ce}/features/task/commonjs.ts`;
  const imported = "const { RecordService: Legacy } = require('../record/record.service');";
  f.write(consumer, imported);
  const baseline = collectDependencies(f.root);
  assert.deepEqual(baseline, [edge(consumer)]);
  f.write(
    consumer,
    `${imported}\nexport class Consumer { constructor(@Inject(Legacy) records) {} }`
  );
  assert.deepEqual(
    byKey(collectDependencies(f.root)),
    byKey([...baseline, edge(consumer, 'injection', 'Consumer')])
  );
});

test('an object-rest binding is not a named CommonJS export', (t) => {
  const f = fixture(t);
  f.write(
    `${ce}/features/task/rest.ts`,
    "const { OtherService: ignored, ...RecordService } = require('../record/record.service'); export class Consumer { constructor(@Inject(RecordService) token) {} }"
  );
  assert.deepEqual(collectDependencies(f.root), []);
});

test('a locally shadowed require never creates an engine dependency', (t) => {
  const f = fixture(t);
  f.write(
    `${ce}/features/task/shadow.ts`,
    "export function local(require: (name: string) => unknown) { require('../record/record.service'); }"
  );
  assert.deepEqual(collectDependencies(f.root), []);
});

test('shorthand metadata follows its initializer and retains the module owner', (t) => {
  const f = fixture(t);
  const consumer = `${ce}/features/task/shorthand.ts`;
  const first =
    "import { RecordService } from '../record/record.service'; const inner = [RecordService]; const providers = inner;";
  f.write(consumer, first);
  const baseline = collectDependencies(f.root);
  f.write(consumer, `${first}\n@Module({ providers }) export class ConsumerModule {}`);
  assert.deepEqual(
    byKey(collectDependencies(f.root)),
    byKey([...baseline, edge(consumer, 'provider', 'ConsumerModule:providers')])
  );
});

test('CommonJS namespace injection resolves the accessed service, not the module container', (t) => {
  const f = fixture(t);
  const consumer = `${ce}/features/task/namespace.ts`;
  const imported = "const Legacy = require('../record/record.service');";
  f.write(consumer, imported);
  const baseline = collectDependencies(f.root);
  f.write(
    consumer,
    `${imported}\nexport class Consumer { constructor(@Inject(Legacy.RecordService) records) {} }`
  );
  assert.deepEqual(
    byKey(collectDependencies(f.root)),
    byKey([...baseline, edge(consumer, 'injection', 'Consumer')])
  );
});

test('retains legacy identity through EE subclass wrappers without class-name guessing', (t) => {
  const f = fixture(t);
  const wrapper = `${ee}/features/override/engine-wrapper.ts`;
  f.write(
    wrapper,
    "import { RecordService as Base } from '@teable/backend/features/record/record.service'; export class EnterpriseRecords extends Base {}"
  );
  const consumer = `${ee}/features/task/consumer.ts`;
  f.write(
    consumer,
    "import { EnterpriseRecords as R } from '../override/engine-wrapper'; export class Consumer { constructor(records: R) {} }"
  );
  const expected = edge(consumer, 'injection', 'Consumer', wrapper, 'EnterpriseRecords');
  assert.ok(
    collectDependencies(f.root).some((item) => JSON.stringify(item) === JSON.stringify(expected))
  );
});

test('allows local same-named symbols, host services, v2 adapters and legacy internal wiring', (t) => {
  const f = fixture(t);
  f.write(`${ce}/features/table/table-move.service.ts`, 'export class TableMoveService {}');
  f.write(
    `${ce}/features/record/cross-base-link-access.service.ts`,
    'export class CrossBaseLinkAccessService {}'
  );
  f.write(
    `${ce}/features/record/open-api/record-open-api-v2.service.ts`,
    'export class RecordOpenApiV2Service {}'
  );
  f.write(
    `${ce}/features/record/internal.ts`,
    "import { FieldService } from '../field/field.service'; export class Worker { constructor(field: FieldService) {} }"
  );
  f.write(
    `${ce}/features/v2/host.ts`,
    `
    import { TableMoveService } from '../table/table-move.service';
    import { CrossBaseLinkAccessService } from '../record/cross-base-link-access.service';
    import { PermissionService } from '../auth/permission.service';
    import { RecordOpenApiV2Service } from '../record/open-api/record-open-api-v2.service';
    class RecordService {}
    export class Consumer { constructor(a: RecordService, b: PermissionService, c: TableMoveService, d: CrossBaseLinkAccessService, e: RecordOpenApiV2Service) {} }
    const message = "import { RecordService } from '../record/record.service'";
  `
  );
  assert.deepEqual(collectDependencies(f.root), []);
});

test('host seams still expose nested legacy imports, injections and module registration', (t) => {
  const f = fixture(t);
  const hostService = `${ce}/features/field/open-api/field-dependency-read.service.ts`;
  const hostModule = `${ce}/features/table/table-move.module.ts`;
  f.write(
    hostService,
    `
    import { RecordService } from '../../record/record.service';
    export class FieldDependencyReadService { constructor(records: RecordService) {} }
  `
  );
  f.write(
    hostModule,
    `
    import { RecordService } from '../record/record.service';
    @Module({ providers: [RecordService] })
    export class TableMoveModule {}
  `
  );
  f.write(
    `${ce}/features/v2/host.ts`,
    `
    import { FieldDependencyReadService } from '../field/open-api/field-dependency-read.service';
    import { TableMoveModule } from '../table/table-move.module';
    @Module({ imports: [TableMoveModule], providers: [FieldDependencyReadService] })
    export class Consumer {}
  `
  );
  assert.deepEqual(
    byKey(collectDependencies(f.root)),
    byKey([
      edge(hostService),
      edge(hostService, 'injection', 'FieldDependencyReadService'),
      edge(hostModule),
      edge(hostModule, 'provider', 'TableMoveModule:providers'),
    ])
  );
});

test('tracks query-builder interface and custom injection decorator identities', (t) => {
  const f = fixture(t);
  const target = `${ce}/features/record/query-builder/index.ts`;
  f.write(
    target,
    'export interface IRecordQueryBuilder {} export const InjectRecordQueryBuilder = () => () => {};'
  );
  const consumer = `${ce}/features/database-view/consumer.ts`;
  f.write(
    consumer,
    "import { IRecordQueryBuilder as Q, InjectRecordQueryBuilder as InjectQ } from '../record/query-builder'; export class Consumer { constructor(@InjectQ() query: Q) {} }"
  );
  assert.deepEqual(
    byKey(collectDependencies(f.root)),
    byKey([
      edge(consumer, 'import', '', target, 'IRecordQueryBuilder'),
      edge(consumer, 'import', '', target, 'InjectRecordQueryBuilder'),
      edge(consumer, 'injection', 'Consumer', target, 'IRecordQueryBuilder'),
      edge(consumer, 'injection', 'Consumer', target, 'InjectRecordQueryBuilder'),
    ])
  );
});

test('the CLI rejects a dependency even if its exact edge was manually added to the baseline', (t) => {
  const f = fixture(t, { legacySources: false });
  const consumer = `${ee}/features/v2/consumer.ts`;
  const retainedInterface = `${ce}/features/record/query-builder/record-query-builder.interface.ts`;
  f.write(
    retainedInterface,
    'export interface IRecordQueryBuilder {} export interface IRecordQueryFilterContext {}'
  );
  f.write(
    `${ce}/db-provider/postgres.provider.ts`,
    "import type { IRecordQueryFilterContext } from '../features/record/query-builder/record-query-builder.interface';\n" +
      'export class PostgresProvider { filter(context: IRecordQueryFilterContext) { return context; } }'
  );
  const cli = () => spawnSync(process.execPath, [script, '--root', f.root], { encoding: 'utf8' });

  f.write(baseline, '[]');
  assert.equal(cli().status, 0);

  f.write(
    consumer,
    "import type { IRecordQueryBuilder } from '@teable/backend/features/record/query-builder/record-query-builder.interface';"
  );
  let result = cli();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /NEW v1 dependency:.*consumer.ts.*IRecordQueryBuilder/);

  f.write(baseline, JSON.stringify(collectDependencies(f.root)));
  result = cli();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /retired v1 dependency baseline must stay empty/);
});

test('rejects a V2 host import of legacy query-builder options', (t) => {
  const f = fixture(t, { legacySources: false });
  const consumer = `${ee}/features/v2/consumer.ts`;
  const contract = `${ce}/features/record/query-builder/record-query-builder.interface.ts`;
  f.write(baseline, '[]');
  f.write(contract, 'export interface ICreateRecordQueryBuilderOptions { tableId: string }');
  f.write(
    consumer,
    "import type { ICreateRecordQueryBuilderOptions as Options } from '@teable/backend/features/record/query-builder/record-query-builder.interface';\n" +
      'export function build(options: Options) { return options.tableId; }'
  );
  assert.throws(() => checkDependencies(f.root), {
    message: `NEW v1 dependency: v2-host: ${consumer} -> ${contract}#ICreateRecordQueryBuilderOptions (import)`,
  });
});

test('rejects orphaned engine implementations in both backend roots with an empty dependency graph', (t) => {
  const f = fixture(t, { legacySources: false });
  const retiredFiles = [
    `${ce}/features/calculation/link.service.ts`,
    `${ee}/features/community/base/base-import.service.ts`,
    `${ee}/features/community/record/record.service.ts`,
    `${ee}/features/field/field-calculate/restored.mjs`,
    `${ce}/features/record/compatibility-engine.service.ts`,
    `${ee}/features/community/record/compatibility-v2.ts`,
    `${ce}/features/view/model/factory.ts`,
  ];
  f.write(baseline, '[]');
  for (const file of retiredFiles) f.write(file, 'export class Restored {}');

  assert.deepEqual(collectDependencies(f.root), []);
  assert.throws(
    () => checkDependencies(f.root),
    (error) => {
      for (const file of retiredFiles) {
        assert.ok(error.message.includes(`RETIRED v1 engine source: ${file}`));
      }
      return true;
    }
  );
});

test('rejects a restored deleted path even after it is added to the retained inventory', (t) => {
  const f = fixture(t, { legacySources: false });
  const deletedPaths = [
    'db-provider/search-query/get-offset.ts',
    'features/view/model/factory.ts',
  ];
  const permitted = 'db-provider/search-query/host-compatibility.ts';
  const amendedGuard = 'nest-v1-dependencies.mjs';
  const injectedEntries = [...deletedPaths, permitted]
    .map((path) => JSON.stringify(path))
    .join(',\n');
  // Exercise a proposed inventory change without making it configurable in the real CLI.
  f.write(
    amendedGuard,
    readFileSync(script, 'utf8')
      .replace("from 'typescript';", `from ${JSON.stringify(import.meta.resolve('typescript'))};`)
      .replace(
        'const retainedCommunitySources = new Set([',
        `const retainedCommunitySources = new Set([\n${injectedEntries},`
      )
  );
  const cli = () =>
    spawnSync(process.execPath, [resolve(f.root, amendedGuard), '--root', f.root], {
      encoding: 'utf8',
    });
  f.write(baseline, '[]');
  f.write(`${ce}/${permitted}`, 'export function hostCompatibility() {}');
  const control = cli();
  assert.equal(control.status, 0, control.stderr);

  for (const deleted of deletedPaths) {
    f.write(`${ce}/${deleted}`, 'export function restored() {}');
  }
  const restored = cli();
  assert.equal(restored.status, 1);
  assert.equal(
    restored.stderr.trim(),
    deletedPaths.map((deleted) => `RETIRED v1 engine source: ${ce}/${deleted}`).join('\n')
  );
});

test('allows the base-node dependency graph used by the retained move service', (t) => {
  const f = fixture(t, { legacySources: false });
  f.write(baseline, '[]');
  f.write(
    `${ce}/features/base-node/base-dependency-graph.service.ts`,
    'export class BaseDependencyGraphService { neighbours() { return []; } }'
  );
  f.write(
    `${ce}/features/base-node/base-node-move.service.ts`,
    "import { BaseDependencyGraphService } from './base-dependency-graph.service';\n" +
      'export class BaseNodeMoveService { constructor(readonly graph: BaseDependencyGraphService) {} }'
  );
  assert.deepEqual(checkDependencies(f.root), []);
});

test('rejects a renamed v1 query helper imported by the retained Postgres provider', (t) => {
  const f = fixture(t, { legacySources: false });
  const provider = `${ce}/db-provider/postgres.provider.ts`;
  const helper = `${ce}/db-provider/search-query/get-offset-compat.ts`;
  f.write(baseline, '[]');
  f.write(helper, 'export function getOffset(take: number, page: number) { return take * page; }');
  f.write(
    provider,
    "import { getOffset } from './search-query/get-offset-compat';\n" +
      'export class PostgresProvider { search(take: number, page: number) { return getOffset(take, page); } }'
  );
  assert.deepEqual(collectDependencies(f.root), [
    edge(provider, 'import', '', helper, 'getOffset'),
  ]);
  assert.throws(() => checkDependencies(f.root), {
    message: `RETIRED v1 engine source: ${helper}`,
  });
});

test('rejects a renamed v1 executor reached through a retained record controller helper', (t) => {
  const f = fixture(t, { legacySources: false });
  const controller = `${ce}/features/record/open-api/record-open-api.controller.ts`;
  const bridge = `${ce}/features/record/open-api/link-cell-value.util.ts`;
  const executor = `${ce}/features/record/legacy-executor.ts`;
  f.write(baseline, '[]');
  f.write(executor, 'export function executeLegacyQuery(query: () => unknown) { return query(); }');
  f.write(bridge, "export { executeLegacyQuery as readLinkCell } from '../legacy-executor';");
  f.write(
    controller,
    "import { readLinkCell } from './link-cell-value.util';\n" +
      'export class RecordOpenApiController { read(query: () => unknown) { return readLinkCell(query); } }'
  );
  assert.deepEqual(
    byKey(collectDependencies(f.root)),
    byKey([
      edge(controller, 'import', '', executor, 'executeLegacyQuery'),
      edge(bridge, 'export', '', executor, 'executeLegacyQuery'),
    ])
  );
  assert.throws(() => checkDependencies(f.root), {
    message: `RETIRED v1 engine source: ${executor}`,
  });
});

test('formatting and local import aliases do not change dependency identities', (t) => {
  const f = fixture(t);
  const consumer = `${ce}/features/task/consumer.ts`;
  f.write(
    consumer,
    "import { RecordService as Old } from '../record/record.service'; export class Consumer { constructor(records: Old) {} }"
  );
  const baseline = collectDependencies(f.root);
  f.write(
    consumer,
    "\n// header\nimport { RecordService as New } from '../record/record.service';\n\nexport class Consumer {\n constructor(other: New) {}\n}\n"
  );
  assert.deepEqual(collectDependencies(f.root), baseline);
});

test('fails closed on missing roots and invalid TypeScript', (t) => {
  const f = fixture(t);
  f.write(`${ce}/features/v2/broken.ts`, 'export class {');
  assert.throws(() => collectDependencies(f.root), /expected|Unexpected/);
  rmSync(join(f.root, ee), { recursive: true });
  assert.throws(() => collectDependencies(f.root), /ENOENT/);
});

test('real Nest sources contain no restored v1 engine or dependencies', () => {
  const root = resolve(dirname(script), '../../../..');
  checkDependencies(root);
});
