import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import {
  Api,
  assembleModel,
  Auth,
  Authority,
  Command,
  compileDomainSync,
  count,
  Dashboard,
  DomainCompileError,
  Entity,
  Event,
  Folder,
  Integration,
  Model,
  Module,
  Page,
  Policy,
  primary,
  Projection,
  Query,
  QueryLibrary,
  ref,
  Rejection,
  Routine,
  Saga,
  Secret,
  Seed,
  select,
  Story,
  Workflow,
} from './index';

describe('assembleModel nested export collection & Page inline auto-collection', () => {
  it('recursively collects all DSL export kinds, RejectionClass, cycles, and nested seeds inside workspaceAssets while skipping Effect Schemas', () => {
    const StatusSchema = Schema.Literals(['Draft', 'Active', 'Closed']);
    const FilterSchema = Schema.Struct({ status: Schema.optional(StatusSchema) });

    const Account = Entity('Account', {
      name: Schema.NonEmptyString.pipe(primary),
      tier: select(['Free', 'Pro']),
    });
    const Route = Entity('Route', {
      name: Schema.NonEmptyString.pipe(primary),
      account: ref(Account),
      status: StatusSchema,
    });
    const RouteMetric = Entity('RouteMetric', {
      bucket: Schema.NonEmptyString.pipe(primary),
      total: Schema.Number,
    });
    const ExtraEntity = Entity('ExtraNote', {
      title: Schema.NonEmptyString.pipe(primary),
    });

    const routeCreated = Event.recordCreated('RouteCreated', Route);
    const routeActive = Event.recordMatches('RouteActive', Route, (f) => [f.status.eq('Active')]);

    const q = Query.all({ routes: Route, accounts: Account });
    const statsQuery = Query.aggregate('routeStats', {
      from: Route,
      input: FilterSchema,
      metrics: () => ({ totalRoutes: count() }),
    });
    const actions = Command.crud(Route);

    const RoutesPage = Page('Routes', {
      route: '/routes',
      title: 'Routes',
      queries: { routes: q.routes },
      actions: { createRoute: actions.create },
    });

    const NotifyWorkflow = Workflow.define('NotifyRouteActive', {
      on: routeActive,
      steps: [],
      async: true,
    });
    const AuditPolicy = Policy.on('AuditRouteCreated', {
      event: routeCreated,
      run: () => Effect.void,
    });
    const DailyRoutine = Routine.schedule('DailyRouteAudit', {
      cron: '0 9 * * *',
      reads: [q.routes],
      commands: [actions.update],
      goal: 'Review active routes',
    });

    const AppAuth = Auth.identity({
      providers: ['emailOtp'],
      profile: Account,
      emailField: 'name',
      roleField: 'tier',
    });
    const OpsRole = Authority.role('OpsRole', {
      run: (ctx) =>
        Effect.gen(function* () {
          yield* ctx.grant(Route, { access: 'editor' });
        }),
    });
    const AppAuthority = Authority.matrix({
      enabled: true,
      defaultRole: OpsRole,
      roles: [OpsRole],
    });

    const RouteInvalidRejection = Rejection.define('RouteInvalidRejection', {
      reason: Schema.String,
    });
    const RouteProjection = Projection.on('RouteCounterProj', {
      onEvent: routeCreated,
      writesTo: RouteMetric,
      apply: () => undefined,
    });
    const RoutesFolder = Folder.define('RoutesFolder', [Route]);
    const RoutesDashboard = Dashboard.define('RoutesDashboard', {
      widgets: [Dashboard.metric('TotalRoutes', { entity: Route, metric: { func: 'count' } })],
    });
    const RoutesLibrary = QueryLibrary.define('RoutesSummaryLib', {
      definition: ({ table }) => ({
        version: 2,
        kind: 'records',
        tableId: table(Route),
        select: [],
      }),
    });
    const WebhookSecret = Secret.ref('ROUTE_WEBHOOK_SECRET', { required: false });
    const SlackIntegration = Integration.use('slack', { required: false });
    const RouteIdSchema = Schema.String.pipe(Schema.brand('RouteId'));
    const ProvisionSaga = Saga.define('provisionRouteSaga', {
      input: Schema.Struct({ routeId: RouteIdSchema }),
      rejects: [RouteInvalidRejection],
      steps: [
        {
          name: 'init',
          execute: (_ctx, input) => Effect.succeed({ routeId: input.routeId }),
          compensate: () => Effect.void,
        },
      ],
    });
    const PublicApi = Api('PublicRoutesApi', {
      queries: [statsQuery],
      commands: [actions.create],
    });
    const RouteStory = Story.define('Route smoke story')
      .given(Seed.dataset([Seed.entity(Account, [{ $id: 'acc_1', name: 'Acme', tier: 'Pro' }])]))
      .when(actions.create, { name: 'Main', account: '$acc_1', status: 'Draft' })
      .expectOk();
    const ExtraModule = Module('ExtraMod', { entities: [ExtraEntity] });

    const cyclicContainer: Record<string, unknown> = {
      ...q,
      ...actions,
      page: RoutesPage,
      statsQuery,
      StatusSchema,
      FilterSchema,
    };
    cyclicContainer.self = cyclicContainer;

    const model = assembleModel('WorkspaceAssetsApp', {
      Account,
      Route,
      RouteMetric,
      AppAuth,
      workspaceAssets: [
        cyclicContainer,
        [
          {
            workflows: [NotifyWorkflow, AuditPolicy],
            routines: [DailyRoutine],
            events: [routeCreated, routeActive],
            authority: { roles: [OpsRole], matrix: AppAuthority },
            platform: {
              projection: RouteProjection,
              folder: RoutesFolder,
              dashboard: RoutesDashboard,
              queryLibrary: RoutesLibrary,
              secret: WebhookSecret,
              integration: SlackIntegration,
              saga: ProvisionSaga,
              api: PublicApi,
              story: RouteStory,
              rejection: RouteInvalidRejection,
              mod: ExtraModule,
            },
            seeds: {
              Account: [{ $id: 'acc_seed', name: 'SeededCo', tier: 'Free' }],
            },
          },
        ],
      ],
      seeds: Seed.dataset([
        Seed.entity(Route, [{ name: 'PrimaryRoute', account: 'acc_seed', status: 'Active' }]),
      ]),
    });

    const ir = compileDomainSync(model);
    expect(ir.entities.map((e) => e.name)).toEqual(
      expect.arrayContaining(['Account', 'Route', 'RouteMetric', 'ExtraNote'])
    );
    expect(ir.pages.map((p) => p.name)).toEqual(['Routes']);
    expect(ir.queries.map((x) => x.name)).toEqual(
      expect.arrayContaining(['routes', 'accounts', 'routeStats'])
    );
    expect(ir.commands.map((c) => c.name)).toEqual(
      expect.arrayContaining(['createRoute', 'updateRoute', 'deleteRoute'])
    );
    expect(ir.workflows.map((w) => w.name)).toEqual(
      expect.arrayContaining(['NotifyRouteActive', 'AuditRouteCreated'])
    );
    expect(ir.policies?.map((p) => p.name)).toEqual(['AuditRouteCreated']);
    expect(ir.routines.map((r) => r.name)).toEqual(['DailyRouteAudit']);
    expect(ir.events.map((e) => e.name)).toEqual(
      expect.arrayContaining(['RouteCreated', 'RouteActive'])
    );
    expect(ir.authority?.roles.map((r) => r.name)).toEqual(['OpsRole']);
    expect(ir.projections.map((p) => p.name)).toEqual(['RouteCounterProj']);
    expect(ir.folders?.map((f) => f.name)).toEqual(['RoutesFolder']);
    expect(ir.dashboards?.map((d) => d.name)).toEqual(['RoutesDashboard']);
    expect(ir.queryLibrary?.map((ql) => ql.name)).toEqual(['RoutesSummaryLib']);
    expect(model.queryLibraries?.map((ql) => ql.name)).toEqual(['RoutesSummaryLib']);
    expect(ir.secrets?.map((s) => s.alias)).toEqual(['ROUTE_WEBHOOK_SECRET']);
    expect(ir.integrations?.map((i) => i.toolkit)).toEqual(['slack']);
    expect(ir.sagas?.map((s) => s.name)).toEqual(['provisionRouteSaga']);
    expect(ir.api?.name).toBe('PublicRoutesApi');
    expect(ir.auth?.profileEntity).toBe('Account');
    expect(model.stories?.map((s) => s.name)).toEqual(['Route smoke story']);
    expect(ir.rejections?.map((r) => r.tag)).toEqual(['RouteInvalidRejection']);
    expect(ir.modules).toContain('ExtraMod');
    const accountSeeds = model.seeds ? Reflect.get(model.seeds, 'Account') : undefined;
    const routeSeeds = model.seeds ? Reflect.get(model.seeds, 'Route') : undefined;
    expect(Array.isArray(accountSeeds) ? accountSeeds : []).toHaveLength(1);
    expect(Array.isArray(routeSeeds) ? routeSeeds : []).toHaveLength(1);
  });

  it('auto-collects inline Page.queries and Page.actions across assembleModel styles without altering Model()', () => {
    const Route = Entity('Route', {
      name: Schema.NonEmptyString.pipe(primary),
      active: Schema.Boolean,
    });

    const inlineTopPage = Page('RoutesTop', {
      route: '/routes-top',
      queries: Query.all({ routesTop: Route }),
      actions: Command.crud(Route, { prefix: 'top' }),
    });
    const inlineArrayPage = Page('RoutesArray', {
      route: '/routes-array',
      queries: Query.all({ routesArray: Route }),
      actions: Command.crud(Route, { prefix: 'arr' }),
    });
    const inlineNestedPage = Page('RoutesNested', {
      route: '/routes-nested',
      queries: Query.all({ routesNested: Route }),
      actions: Command.crud(Route, { prefix: 'nested' }),
    });

    const model = assembleModel('InlinePagesApp', Route, inlineTopPage, [inlineArrayPage], {
      pages: { nested: [inlineNestedPage] },
    });

    const ir = compileDomainSync(model);
    expect(ir.pages.map((p) => p.name)).toEqual(['RoutesTop', 'RoutesArray', 'RoutesNested']);
    expect(ir.queries.map((q) => q.name)).toEqual(['routesTop', 'routesArray', 'routesNested']);
    expect(ir.commands.map((c) => c.name)).toEqual(
      expect.arrayContaining([
        'topCreateRoute',
        'topUpdateRoute',
        'topDeleteRoute',
        'arrCreateRoute',
        'arrUpdateRoute',
        'arrDeleteRoute',
        'nestedCreateRoute',
        'nestedUpdateRoute',
        'nestedDeleteRoute',
      ])
    );

    // Model() itself must preserve explicit registration semantics (UNKNOWN_PAGE_QUERY / UNKNOWN_PAGE_ACTION)
    const explicitOnlyModel = Model('ExplicitModelCheck', {
      entities: [Route],
      pages: [inlineTopPage],
    });
    try {
      compileDomainSync(explicitOnlyModel);
      expect.unreachable(
        'Expected Model() to still reject unregistered inline page queries/actions'
      );
    } catch (err) {
      if (!(err instanceof DomainCompileError)) {
        throw err;
      }
      const codes = err.diagnostics.map((d) => d.code);
      expect(codes).toEqual(expect.arrayContaining(['UNKNOWN_PAGE_QUERY', 'UNKNOWN_PAGE_ACTION']));
    }
  });

  it('deduplicates shared QueryDef, CommandDef, PageDef, EntityDef, and SeedDataset across top-level, nested, and Page refs', () => {
    const Task = Entity('Task', {
      title: Schema.NonEmptyString.pipe(primary),
    });
    const sharedQuery = Query.records('sharedTasks', {
      from: Task,
      select: (f) => [f.title],
    });
    const sharedCommand = Command.create('createSharedTask', {
      target: Task,
      input: Schema.Struct({ title: Schema.NonEmptyString }),
    });
    const pageA = Page('TasksA', {
      route: '/tasks-a',
      queries: { tasks: sharedQuery },
      actions: { create: sharedCommand },
    });
    const pageB = Page('TasksB', {
      route: '/tasks-b',
      queries: { tasks: sharedQuery },
      actions: { create: sharedCommand },
    });
    const sharedSeed = Seed.entity(Task, [{ title: 'First task' }]);
    const sharedModule = Module('TaskMod', { entities: [Task] });

    const model = assembleModel('DedupApp', {
      Task,
      sharedQuery,
      sharedCommand,
      sharedModule,
      sharedSeed,
      pageA,
      nested: {
        Task,
        sharedQuery,
        sharedCommand,
        sharedModule,
        pages: [pageA, pageB],
        seeds: [sharedSeed],
      },
    });

    expect(model.entities).toHaveLength(1);
    expect(model.queries).toHaveLength(1);
    expect(model.queries[0]).toBe(sharedQuery);
    expect(model.commands).toHaveLength(1);
    expect(model.commands[0]).toBe(sharedCommand);
    expect(model.pages.map((p) => p.name)).toEqual(['TasksA', 'TasksB']);
    expect(model.moduleNames).toEqual(['TaskMod']);
    const taskSeeds = model.seeds ? Reflect.get(model.seeds, 'Task') : undefined;
    expect(Array.isArray(taskSeeds) ? taskSeeds : []).toHaveLength(1);

    const ir = compileDomainSync(model);
    expect(ir.queries.map((q) => q.name)).toEqual(['sharedTasks']);
    expect(ir.commands.map((c) => c.name)).toEqual(['createSharedTask']);
  });
});
