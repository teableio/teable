import { PostgresDataQueryExecutor } from '@teable/v2-adapter-table-repository-postgres';
import {
  createV2NodeTestContainer,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  ActorId,
  CreateFieldCommand,
  CreateRecordCommand,
  CreateViewCommand,
  ListTableRecordsQuery,
  NoopLogger,
  RecordQueryPluginRunner,
  TableByIdSpec,
  TableId,
  v2CoreTokens,
  type CreateFieldResult,
  type ICommandBus,
  type IExecutionContext,
  type IQueryBus,
  type ListTableRecordsResult,
  startOperationAttribution,
} from '@teable/v2-core';
import { DataQueryDefinition, DataQueryService } from '@teable/v2-data-query';
import * as Schema from 'effect/Schema';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildV2CreateViewCommandInput } from './adapters/extended-fields-http';
import {
  applyDomainPlanToV2,
  assembleModel,
  Auth,
  Command,
  compileDomainSync,
  count,
  emitAppContract,
  emitAuthManifest,
  emitAutomationBlueprints,
  emitDataQueryManifest,
  Entity,
  Event,
  expr,
  fn,
  formatting,
  formula,
  label,
  linkOptions,
  lookup,
  Middleware,
  Model,
  planDomainChanges,
  primary,
  provisionDomainToV2,
  Query,
  ref,
  refMany,
  rollup,
  Routine,
  Seed,
  select,
  selfRef,
  seedDomainToV2,
  view,
  Workflow,
  type LiveTableSnapshot,
} from './index';

describe('@teable/v2-domain PGlite real v2 integration', () => {
  let testContainer: IV2NodeTestContainer;
  let commandBus: ICommandBus;
  let context: IExecutionContext;
  let queryService: DataQueryService;

  beforeAll(async () => {
    process.env.TEABLE_V2_TEST_DATABASE_URL =
      process.env.TEABLE_V2_TEST_DATABASE_URL || 'memory://';
    testContainer = await createV2NodeTestContainer({ logLevel: 'silent' });
    commandBus = testContainer.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    context = {
      actorId: ActorId.create('system')._unsafeUnwrap(),
      operationAttribution: startOperationAttribution(),
    };
    queryService = new DataQueryService(
      testContainer.tableRepository,
      new RecordQueryPluginRunner([], new NoopLogger()),
      new PostgresDataQueryExecutor(testContainer.dataDb)
    );
  }, 120_000);

  afterAll(async () => {
    await testContainer?.dispose();
  });

  it('provisions CRM + executes parameterized DataQueryService + evolves Day-2 with unmanaged UI column & live rows preserved', async () => {
    const CustomerId = Schema.String.pipe(Schema.brand('CustomerId'));
    const DealStage = Schema.Literals(['Lead', 'Qualified', 'Proposal', 'Won', 'Lost']);

    const Customer = Entity('Customer', {
      id: CustomerId,
      name: Schema.NonEmptyString.pipe(primary),
      tier: Schema.Literals(['SMB', 'MidMarket', 'Enterprise']),
    });

    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString,
        customer: CustomerId,
        amount: Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
        stage: DealStage,
        weightedAmount: Schema.Number.pipe(formula("IF({stage}='Won',{amount},{amount}*0.5)")),
      },
      { views: { Board: view.kanban('stage') } }
    );

    const PipelineByStage = Query.aggregate('pipelineByStage', {
      from: Deal,
      input: Schema.Struct({ minAmount: Schema.optional(Schema.Number) }),
      where: (f) => [f.stage.neq('Lost'), f.amount.gteParam('minAmount', true)],
      groupBy: (f) => [f.stage],
      metrics: (f) => ({ totalAmount: f.amount.sum(), dealCount: count() }),
    });

    const BigDealWon = Event.recordMatches('BigDealWon', Deal, (f) => [
      f.stage.eq('Won'),
      f.amount.gte(100000),
    ]);
    const NotifyBigWin = Workflow.on('NotifyBigWin', BigDealWon, [
      Workflow.sendEmail({ to: 'sales@acme.com', subject: 'Big Deal!' }),
    ]);
    const WeeklyBrief = Routine.schedule('WeeklyBrief', {
      cron: '0 9 * * 1',
      reads: [PipelineByStage],
      goal: 'Summarize stalled deals',
    });

    const crmV1 = compileDomainSync(
      Model('CRM', {
        entities: [Customer, Deal],
        queries: [PipelineByStage],
        workflows: [NotifyBigWin],
        routines: [WeeklyBrief],
      })
    );

    const prov = await provisionDomainToV2({
      ir: crmV1,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });

    const custBinding = prov.bindings.entities.Customer!;
    const dealBinding = prov.bindings.entities.Deal!;

    const c1Res = await commandBus.execute<
      CreateRecordCommand,
      { record: { id(): { toString(): string } } }
    >(
      context,
      CreateRecordCommand.create({
        tableId: custBinding.tableId,
        fieldKeyType: 'id',
        fields: {
          [custBinding.fields.name!]: 'Acme Corp',
          [custBinding.fields.tier!]: 'Enterprise',
        },
      })._unsafeUnwrap()
    );
    const c1Id = c1Res._unsafeUnwrap().record.id().toString();

    for (const [title, amount, stage] of [
      ['Cloud Migration', 180000, 'Proposal'],
      ['Data Lake', 120000, 'Won'],
      ['Pilot', 40000, 'Lost'],
    ] as const) {
      const r = await commandBus.execute(
        context,
        CreateRecordCommand.create({
          tableId: dealBinding.tableId,
          fieldKeyType: 'id',
          fields: {
            [dealBinding.fields.title!]: title,
            [dealBinding.fields.customer!]: { id: c1Id },
            [dealBinding.fields.amount!]: amount,
            [dealBinding.fields.stage!]: stage,
          },
        })._unsafeUnwrap()
      );
      expect(r.isOk()).toBe(true);
    }

    await testContainer.processOutbox();

    const emittedQueries = emitDataQueryManifest(crmV1, prov.bindings);
    expect(emittedQueries.yaml).toContain('pipelineByStage');
    expect(emittedQueries.clientTs).toContain('pipelineByStage');

    const def = DataQueryDefinition.create(
      emittedQueries.definitions.pipelineByStage!
    )._unsafeUnwrap();
    const validation = await queryService.validate(context, def);
    expect(validation.isOk()).toBe(true);

    const execRes = await queryService.execute(context, def, {
      parameters: { minAmount: 100000 },
    });
    expect(execRes.isOk()).toBe(true);
    const rows = execRes._unsafeUnwrap().rows;
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 'Proposal', totalAmount: 180000 }),
        expect.objectContaining({ stage: 'Won', totalAmount: 120000 }),
      ])
    );

    const appContract = emitAppContract(crmV1, prov.bindings);
    expect(appContract.entityMetaJson).toContain(dealBinding.tableId);
    const auto = emitAutomationBlueprints(crmV1, prov.bindings);
    expect(auto.workflows[0]?.trigger.type).toBe('RecordMatchesConditions');
    expect(auto.routines[0]?.allowedQueries).toEqual(['pipelineByStage']);

    const uiFieldRes = await commandBus.execute(
      context,
      CreateFieldCommand.create({
        baseId: testContainer.baseId.toString(),
        tableId: dealBinding.tableId,
        field: { type: 'singleLineText', name: 'userNotes' },
      })._unsafeUnwrap()
    );
    expect(uiFieldRes.isOk()).toBe(true);

    const DealStageV2 = Schema.Literals([
      'Lead',
      'Qualified',
      'Proposal',
      'Negotiation',
      'Won',
      'Lost',
    ]);
    const DealV2 = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString,
        customer: CustomerId,
        amount: Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
        stage: DealStageV2,
        weightedAmount: Schema.Number.pipe(formula("IF({stage}='Won',{amount},{amount}*0.5)")),
        priority: Schema.optional(Schema.Literals(['High', 'Medium', 'Low'])),
        expectedCloseDate: Schema.optional(Schema.DateFromString),
      },
      { views: { Board: view.kanban('stage') } }
    );
    const OpenByPriority = Query.aggregate('openDealsByPriority', {
      from: DealV2,
      where: (f) => [f.stage.neq('Lost'), f.stage.neq('Won')],
      groupBy: (f) => [f.priority],
      metrics: (f) => ({ totalAmount: f.amount.sum(), dealCount: count() }),
    });
    const crmV2 = compileDomainSync(
      Model('CRM', {
        entities: [Customer, DealV2],
        queries: [PipelineByStage, OpenByPriority],
      })
    );

    const applied = await applyDomainPlanToV2({
      ir: crmV2,
      prevBindings: prov.bindings,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });
    expect(applied.bindings.entities.Deal?.fields.priority).toBeTruthy();

    const openDef = DataQueryDefinition.create(
      emitDataQueryManifest(crmV2, applied.bindings).definitions.openDealsByPriority!
    )._unsafeUnwrap();
    const openExec = await queryService.execute(context, openDef);
    expect(openExec.isOk()).toBe(true);
    expect(openExec._unsafeUnwrap().rows[0]).toMatchObject({ totalAmount: 180000 });
  }, 120_000);

  it('provisions HR with reverse-link Rollup and relation-joined DataQuery v2', async () => {
    const JobId = Schema.String.pipe(Schema.brand('JobId'));
    const CandidateId = Schema.String.pipe(Schema.brand('CandidateId'));

    const Job = Entity('Job', {
      id: JobId,
      title: Schema.NonEmptyString.pipe(primary),
      dept: Schema.Literals(['Eng', 'Product', 'Sales']),
    });

    const Candidate = Entity('Candidate', {
      id: CandidateId,
      name: Schema.NonEmptyString.pipe(primary),
      job: JobId,
      status: Schema.Literals(['Interviewing', 'OfferApproved', 'Hired', 'Rejected']),
      avgScore: Schema.Number.pipe(rollup('interviews', 'score', 'average')),
    });

    const Interview = Entity('Interview', {
      notes: Schema.NonEmptyString.pipe(primary),
      candidate: CandidateId,
      score: Schema.Int,
    });

    const ItTicket = Entity('ItTicket', {
      summary: Schema.NonEmptyString.pipe(primary),
      candidate: CandidateId,
      done: Schema.Boolean,
    });

    const ActiveCandidates = Query.records('activeCandidates', {
      from: Candidate,
      select: (f, c) => [f.name, f.status, f.avgScore, c.via('job', Job).title],
      where: (f) => [f.status.neq('Rejected')],
    });

    const hrIr = compileDomainSync(
      Model('HR', {
        entities: [Job, Candidate, Interview, ItTicket],
        queries: [ActiveCandidates],
      })
    );

    const prov = await provisionDomainToV2({
      ir: hrIr,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });

    const jobB = prov.bindings.entities.Job!;
    const candB = prov.bindings.entities.Candidate!;
    const intvB = prov.bindings.entities.Interview!;

    const jobRec = (
      await commandBus.execute<CreateRecordCommand, { record: { id(): { toString(): string } } }>(
        context,
        CreateRecordCommand.create({
          tableId: jobB.tableId,
          fieldKeyType: 'id',
          fields: { [jobB.fields.title!]: 'Staff Engineer', [jobB.fields.dept!]: 'Eng' },
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap().record;

    const candRec = (
      await commandBus.execute<CreateRecordCommand, { record: { id(): { toString(): string } } }>(
        context,
        CreateRecordCommand.create({
          tableId: candB.tableId,
          fieldKeyType: 'id',
          fields: {
            [candB.fields.name!]: 'Alice',
            [candB.fields.job!]: { id: jobRec.id().toString() },
            [candB.fields.status!]: 'OfferApproved',
          },
        })._unsafeUnwrap()
      )
    )._unsafeUnwrap().record;

    for (const [notes, score] of [
      ['System design', 5],
      ['Coding', 4],
    ] as const) {
      await commandBus.execute(
        context,
        CreateRecordCommand.create({
          tableId: intvB.tableId,
          fieldKeyType: 'id',
          fields: {
            [intvB.fields.notes!]: notes,
            [intvB.fields.candidate!]: { id: candRec.id().toString() },
            [intvB.fields.score!]: score,
          },
        })._unsafeUnwrap()
      );
    }

    await testContainer.processOutbox();

    const emitted = emitDataQueryManifest(hrIr, prov.bindings);
    const activeDef = DataQueryDefinition.create(
      emitted.definitions.activeCandidates!
    )._unsafeUnwrap();
    const res = await queryService.execute(context, activeDef);
    expect(res.isOk()).toBe(true);
    const rows = res._unsafeUnwrap().rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'Alice',
      status: 'OfferApproved',
      avgScore: 4.5,
      job_title: 'Staff Engineer',
    });
  }, 120_000);

  it('provisions and seeds 11-table LinearOS (self-links, M:N, multi-rollups, V5 multi-joins, Auth, and Day-2 evolution)', async () => {
    const MemberId = Schema.String.pipe(Schema.brand('MemberId'));
    const TeamId = Schema.String.pipe(Schema.brand('TeamId'));
    const CycleId = Schema.String.pipe(Schema.brand('CycleId'));
    const ProjectId = Schema.String.pipe(Schema.brand('ProjectId'));
    const LabelId = Schema.String.pipe(Schema.brand('LabelId'));
    const IssueId = Schema.String.pipe(Schema.brand('IssueId'));

    const Member = Entity('Member', {
      id: MemberId,
      name: Schema.NonEmptyString.pipe(primary),
      email: Schema.NonEmptyString,
      role: Schema.Literals(['Admin', 'Member', 'Lead']),
    });
    const Team = Entity('Team', {
      id: TeamId,
      name: Schema.NonEmptyString.pipe(primary),
      key: Schema.NonEmptyString,
      issueCount: Schema.Int.pipe(rollup('issues', 'title', 'countall')),
    });
    const Cycle = Entity('Cycle', {
      id: CycleId,
      title: Schema.NonEmptyString.pipe(primary),
      startDate: Schema.DateFromString,
      endDate: Schema.DateFromString,
      status: Schema.Literals(['Upcoming', 'Active', 'Completed']),
      issueCount: Schema.Int.pipe(rollup('issues', 'title', 'countall')),
      totalPoints: Schema.Int.pipe(rollup('issues', 'points', 'sum')),
    });
    const Project = Entity('Project', {
      id: ProjectId,
      name: Schema.NonEmptyString.pipe(primary),
      health: Schema.Literals(['OnTrack', 'AtRisk', 'OffTrack']),
      issueCount: Schema.Int.pipe(rollup('issues', 'title', 'countall')),
    });
    const Milestone = Entity('Milestone', {
      title: Schema.NonEmptyString.pipe(primary),
      project: ProjectId,
      dueDate: Schema.DateFromString,
      done: Schema.Boolean,
    });
    const Label = Entity('Label', {
      id: LabelId,
      name: Schema.NonEmptyString.pipe(primary),
      color: Schema.String,
    });
    const Issue = Entity(
      'Issue',
      {
        id: IssueId,
        title: Schema.NonEmptyString.pipe(primary),
        team: TeamId,
        cycle: Schema.optional(CycleId),
        project: Schema.optional(ProjectId),
        assignee: Schema.optional(MemberId),
        parentIssue: Schema.optional(IssueId),
        labels: Schema.optional(Schema.Array(LabelId)),
        priority: Schema.Literals(['Urgent', 'High', 'Medium', 'Low']),
        status: Schema.Literals(['Backlog', 'Todo', 'InProgress', 'Blocked', 'InReview', 'Done']),
        points: Schema.Int,
        priorityScore: Schema.Number.pipe(
          formula("IF({priority}='Urgent',{points}*4,IF({priority}='High',{points}*2,{points}))")
        ),
        loggedHours: Schema.Number.pipe(rollup('timelogs', 'hours', 'sum')),
        commentCount: Schema.Int.pipe(rollup('comments', 'body', 'countall')),
      },
      { views: { Board: view.kanban('status') } }
    );
    const Comment = Entity('Comment', {
      body: Schema.NonEmptyString.pipe(primary),
      issue: IssueId,
      author: MemberId,
    });
    const TimeLog = Entity('TimeLog', {
      summary: Schema.NonEmptyString.pipe(primary),
      issue: IssueId,
      member: MemberId,
      hours: Schema.Number,
    });
    const Release = Entity('Release', {
      version: Schema.NonEmptyString.pipe(primary),
      project: ProjectId,
      released: Schema.Boolean,
    });
    const Incident = Entity('Incident', {
      title: Schema.NonEmptyString.pipe(primary),
      severity: Schema.Literals(['Sev1', 'Sev2', 'Sev3']),
      issue: Schema.optional(IssueId),
      resolved: Schema.Boolean,
    });

    const LinearAuth = Auth.identity({
      providers: ['emailOtp', 'google'],
      profile: Member,
      attribution: [Issue, Comment],
    });
    const LeadOrAdmin = Middleware.role('LeadOrAdmin', ['Lead', 'Admin']);

    const backlogIssues = Query.records('backlogIssues', {
      from: Issue,
      select: (f) => [f.title, f.priority, f.points],
      where: (f) => [f.status.eq('Backlog')],
      sort: (f) => [{ field: f.points, order: 'desc' }],
      limit: 20,
    });
    const issuesByStatus = Query.aggregate('issuesByStatus', {
      from: Issue,
      groupBy: (f) => [f.status],
      metrics: (f) => ({ totalPoints: f.points.sum(), issueCount: count() }),
    });
    const issuesByPriority = Query.aggregate('issuesByPriority', {
      from: Issue,
      groupBy: (f) => [f.priority],
      metrics: () => ({ issueCount: count() }),
    });
    const activeCycleIssues = Query.records('activeCycleIssues', {
      from: Issue,
      input: Schema.Struct({ teamKey: Schema.optional(Schema.String) }),
      select: (f, e) => [
        f.title,
        f.status,
        f.priorityScore,
        f.loggedHours,
        f.commentCount,
        e.via('cycle', Cycle).title,
        e.via('team', Team).name,
      ],
      where: (_f, e) => [
        e.via('cycle', Cycle).status.eq('Active'),
        e.via('team', Team).key.eqParam('teamKey', true),
      ],
      sort: (f) => [{ field: f.priorityScore, order: 'desc' }],
      limit: 25,
    });
    const blockedIssues = Query.records('blockedIssues', {
      from: Issue,
      select: (f, e) => [f.title, e.via('assignee', Member).name, e.via('team', Team).key],
      where: (f) => [f.status.eq('Blocked'), f.parentIssue.isNotEmpty()],
    });
    const openIncidents = Query.records('openIncidents', {
      from: Incident,
      select: (f) => [f.title, f.severity, f.resolved],
      where: (f) => [f.resolved.eq(false)],
    });
    const projectSummary = Query.records('projectSummary', {
      from: Project,
      select: (f) => [f.name, f.health, f.issueCount],
      auth: Auth.required(LinearAuth),
    });

    const IssueIdSchema = Schema.String.pipe(Schema.brand('IssueId'));
    class BlockedIssueCannotComplete extends Schema.TaggedError<BlockedIssueCannotComplete>()(
      'BlockedIssueCannotComplete',
      { issueId: IssueIdSchema }
    ) {}

    const transitionIssueStatus = Command.update('transitionIssueStatus', {
      target: Issue,
      middleware: [LeadOrAdmin],
      auth: Auth.role(LinearAuth, ['Lead', 'Admin']),
      guard: (f) => f.status.neq('Blocked'),
      rejects: [BlockedIssueCannotComplete],
    });
    const sev1Event = Event.recordMatches('Sev1Incident', Incident, (f) => f.severity.eq('Sev1'));
    const notifySev1 = Workflow.on('NotifySev1Incident', sev1Event, [
      Workflow.sendEmail({ to: 'oncall@acme.com', subject: 'Sev1 Incident' }),
    ]);
    const weeklyDigest = Routine.schedule('WeeklyCycleDigest', {
      cron: '0 9 * * 1',
      reads: [issuesByStatus, openIncidents],
      goal: 'Weekly cycle summary',
    });

    const linearV1Model = Model('LinearOS', {
      entities: [
        Member,
        Team,
        Cycle,
        Project,
        Milestone,
        Label,
        Issue,
        Comment,
        TimeLog,
        Release,
        Incident,
      ],
      queries: [
        backlogIssues,
        issuesByStatus,
        issuesByPriority,
        activeCycleIssues,
        blockedIssues,
        openIncidents,
        projectSummary,
      ],
      commands: [transitionIssueStatus],
      workflows: [notifySev1],
      routines: [weeklyDigest],
      auth: LinearAuth,
    });

    const ir1 = compileDomainSync(linearV1Model);
    expect(ir1.entities).toHaveLength(11);
    const prov = await provisionDomainToV2({
      ir: ir1,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });

    const seedRes = await seedDomainToV2({
      ir: ir1,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(Member, [
          { $id: 'm_alice', name: 'Alice', email: 'alice@acme.com', role: 'Lead' },
          { $id: 'm_bob', name: 'Bob', email: 'bob@acme.com', role: 'Member' },
        ]),
        Seed.entity(Team, [{ $id: 't_core', name: 'Core', key: 'COR' }]),
        Seed.entity(Cycle, [
          {
            $id: 'c_1',
            title: 'Sprint 1',
            startDate: '2026-11-01',
            endDate: '2026-11-14',
            status: 'Active',
          },
        ]),
        Seed.entity(Project, [{ $id: 'p_api', name: 'API v2', health: 'OnTrack' }]),
        Seed.entity(Milestone, [
          { title: 'M1 Schema', project: 'p_api', dueDate: '2026-11-10', done: true },
        ]),
        Seed.entity(Label, [
          { $id: 'l_bug', name: 'bug', color: '#e11' },
          { $id: 'l_perf', name: 'perf', color: '#09f' },
        ]),
        Seed.entity(Issue, [
          {
            $id: 'i_root',
            title: 'Ship auth gateway',
            team: 't_core',
            cycle: 'c_1',
            project: 'p_api',
            assignee: 'm_alice',
            labels: ['l_bug', 'l_perf'],
            priority: 'Urgent',
            status: 'InProgress',
            points: 5,
          },
          {
            $id: 'i_child',
            title: 'Fix token refresh',
            team: 't_core',
            cycle: 'c_1',
            project: 'p_api',
            assignee: 'm_bob',
            parentIssue: 'i_root',
            labels: ['l_bug'],
            priority: 'High',
            status: 'Blocked',
            points: 3,
          },
          {
            $id: 'i_backlog',
            title: 'Add audit log export',
            team: 't_core',
            project: 'p_api',
            priority: 'Low',
            status: 'Backlog',
            points: 2,
          },
        ]),
        Seed.entity(Comment, [
          { body: 'LGTM', issue: 'i_root', author: 'm_alice' },
          { body: 'LGTM', issue: 'i_root', author: 'm_bob' },
        ]),
        Seed.entity(TimeLog, [
          { summary: 'Auth setup', issue: 'i_root', member: 'm_alice', hours: 2.5 },
          { summary: 'Tests', issue: 'i_root', member: 'm_bob', hours: 1.5 },
        ]),
        Seed.entity(Release, [{ version: 'v2.0.0', project: 'p_api', released: false }]),
        Seed.entity(Incident, [
          { title: 'Login spike', severity: 'Sev1', issue: 'i_root', resolved: false },
          { title: 'Minor lag', severity: 'Sev3', resolved: true },
        ]),
      ]),
    });
    expect(seedRes.totalCreated).toBe(18);
    expect(seedRes.totalUpdated).toBe(1);

    const emitted1 = emitDataQueryManifest(ir1, prov.bindings);
    const execQuery = async (name: string, parameters?: Record<string, unknown>) => {
      const def = DataQueryDefinition.create(emitted1.definitions[name]!)._unsafeUnwrap();
      const val = await queryService.validate(context, def);
      expect(val.isOk(), `validate(${name})`).toBe(true);
      const res = await queryService.execute(context, def, parameters ? { parameters } : undefined);
      expect(res.isOk(), `execute(${name})`).toBe(true);
      return res._unsafeUnwrap().rows;
    };

    const activeRows = await execQuery('activeCycleIssues', { teamKey: 'COR' });
    expect(activeRows).toHaveLength(2);
    expect(activeRows[0]).toMatchObject({
      title: 'Ship auth gateway',
      priorityScore: 20,
      loggedHours: 4,
      commentCount: 2,
      cycle_title: 'Sprint 1',
      team_name: 'Core',
    });

    const blockedRows = await execQuery('blockedIssues');
    expect(blockedRows).toEqual([
      {
        id: expect.stringMatching(/^rec/),
        title: 'Fix token refresh',
        assignee_name: 'Bob',
        team_key: 'COR',
      },
    ]);
    expect(await execQuery('backlogIssues')).toEqual([
      {
        id: expect.stringMatching(/^rec/),
        title: 'Add audit log export',
        priority: 'Low',
        points: 2,
      },
    ]);
    expect(await execQuery('openIncidents')).toEqual([
      {
        id: expect.stringMatching(/^rec/),
        title: 'Login spike',
        severity: 'Sev1',
        resolved: null,
      },
    ]);
    expect(await execQuery('projectSummary')).toEqual([
      {
        id: expect.stringMatching(/^rec/),
        name: 'API v2',
        health: 'OnTrack',
        issueCount: 3,
      },
    ]);

    const authManifest = emitAuthManifest(ir1, prov.bindings);
    expect(authManifest.loginConfig?.enabled).toBe(true);
    expect(authManifest.attributionTableIds).toHaveLength(2);

    // Day-2 Evolution with unmanaged UI column on Issue
    const issueTableId = prov.bindings.entities.Issue!.tableId;
    const uiColRes = await commandBus.execute<CreateFieldCommand, CreateFieldResult>(
      context,
      CreateFieldCommand.create({
        baseId: testContainer.baseId.toString(),
        tableId: issueTableId,
        field: { type: 'singleLineText', name: 'customerTicketUrl' },
      })._unsafeUnwrap()
    );
    expect(uiColRes.isOk()).toBe(true);
    const uiFieldId = uiColRes
      ._unsafeUnwrap()
      .table.getFields()
      .find((f) => f.name().toString() === 'customerTicketUrl')!
      .id()
      .toString();

    const IssueV2 = Entity(
      'Issue',
      {
        id: IssueId,
        title: Schema.NonEmptyString.pipe(primary),
        team: TeamId,
        cycle: Schema.optional(CycleId),
        project: Schema.optional(ProjectId),
        assignee: Schema.optional(MemberId),
        parentIssue: Schema.optional(IssueId),
        labels: Schema.optional(Schema.Array(LabelId)),
        priority: Schema.Literals(['Urgent', 'High', 'Medium', 'Low']),
        status: Schema.Literals([
          'Backlog',
          'Todo',
          'InProgress',
          'Blocked',
          'InReview',
          'Done',
          'Triage',
        ]),
        points: Schema.Int,
        priorityScore: Schema.Number.pipe(
          formula("IF({priority}='Urgent',{points}*4,IF({priority}='High',{points}*2,{points}))")
        ),
        loggedHours: Schema.Number.pipe(rollup('timelogs', 'hours', 'sum')),
        commentCount: Schema.Int.pipe(rollup('comments', 'body', 'countall')),
        estimateConfidence: Schema.optional(Schema.Literals(['High', 'Medium', 'Low'])),
        dueDate: Schema.optional(Schema.DateFromString),
      },
      { views: { Board: view.kanban('status') } }
    );
    const triageQueue = Query.records('triageQueue', {
      from: IssueV2,
      select: (f) => [f.title, f.status, f.estimateConfidence],
      where: (f) => [f.status.eq('Triage')],
    });
    const ir2 = compileDomainSync(
      Model('LinearOS', {
        entities: [
          Member,
          Team,
          Cycle,
          Project,
          Milestone,
          Label,
          IssueV2,
          Comment,
          TimeLog,
          Release,
          Incident,
        ],
        queries: [
          backlogIssues,
          issuesByStatus,
          issuesByPriority,
          activeCycleIssues,
          blockedIssues,
          openIncidents,
          projectSummary,
          triageQueue,
        ],
        commands: [transitionIssueStatus],
        workflows: [notifySev1],
        routines: [weeklyDigest],
        auth: LinearAuth,
      })
    );

    const liveSnapshots: Record<string, LiveTableSnapshot> = {
      [issueTableId]: {
        tableId: issueTableId,
        name: 'Issue',
        fields: [{ fieldId: uiFieldId, name: 'customerTicketUrl', type: 'singleLineText' }],
      },
    };
    const day2Plan = planDomainChanges(ir2, prov.bindings, liveSnapshots);
    expect(day2Plan.hasConflicts).toBe(false);
    expect(
      day2Plan.items.some((i) => i.action === 'preserve' && i.fieldName === 'customerTicketUrl')
    ).toBe(true);

    const applied = await applyDomainPlanToV2({
      ir: ir2,
      prevBindings: prov.bindings,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
      tableRepository: testContainer.tableRepository,
    });
    expect(applied.bindings.entities.Issue?.fields.estimateConfidence).toBeTruthy();

    const newTriage = await commandBus.execute(
      context,
      CreateRecordCommand.create({
        tableId: issueTableId,
        fieldKeyType: 'id',
        fields: {
          [applied.bindings.entities.Issue!.fields.title!]: 'Incoming bug report',
          [applied.bindings.entities.Issue!.fields.team!]: {
            id: seedRes.recordIdsByEntity.Team!.t_core!,
          },
          [applied.bindings.entities.Issue!.fields.priority!]: 'Medium',
          [applied.bindings.entities.Issue!.fields.status!]: 'Triage',
          [applied.bindings.entities.Issue!.fields.points!]: 2,
          [applied.bindings.entities.Issue!.fields.estimateConfidence!]: 'Medium',
          [uiFieldId]: 'https://zendesk.com/t/1042',
        },
      })._unsafeUnwrap()
    );
    expect(newTriage.isOk()).toBe(true);

    const emitted2 = emitDataQueryManifest(ir2, applied.bindings);
    const triageDef = DataQueryDefinition.create(emitted2.definitions.triageQueue!)._unsafeUnwrap();
    const triageRes = await queryService.execute(context, triageDef);
    expect(triageRes.isOk()).toBe(true);
    expect(triageRes._unsafeUnwrap().rows).toEqual([
      {
        id: expect.stringMatching(/^rec/),
        title: 'Incoming bug report',
        status: 'Triage',
        estimateConfidence: 'Medium',
      },
    ]);

    const reloadedIssueTbl = (
      await testContainer.tableRepository.findOne(
        context,
        TableByIdSpec.create(TableId.create(issueTableId)._unsafeUnwrap())
      )
    )._unsafeUnwrap();
    expect(
      reloadedIssueTbl.getFields().some((f) => f.name().toString() === 'customerTicketUrl')
    ).toBe(true);
  }, 120_000);

  it('disambiguates multiple links between the same two tables via linkOptions.inverseName and distinct rollups', async () => {
    const MemberId = Schema.String.pipe(Schema.brand('MemberId'));
    const Member = Entity('Member', {
      id: MemberId,
      name: Schema.NonEmptyString.pipe(primary),
      assignedCount: Schema.Int.pipe(rollup('assignedIssues', 'title', 'countall')),
      reportedCount: Schema.Int.pipe(rollup('reportedIssues', 'title', 'countall')),
    });
    const Task = Entity('Task', {
      title: Schema.NonEmptyString.pipe(primary),
      assignee: Schema.optional(MemberId).pipe(linkOptions({ inverseName: 'assignedIssues' })),
      reporter: Schema.optional(MemberId).pipe(linkOptions({ inverseName: 'reportedIssues' })),
    });
    const memberSummary = Query.records('memberSummary', {
      from: Member,
      select: (f) => [f.name, f.assignedCount, f.reportedCount],
      sort: (f) => [{ field: f.name, order: 'asc' }],
    });

    const ir = compileDomainSync(
      Model('DualLink', { entities: [Member, Task], queries: [memberSummary] })
    );
    const prov = await provisionDomainToV2({
      ir,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });
    await seedDomainToV2({
      ir,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(Member, [
          { $id: 'm1', name: 'Alice' },
          { $id: 'm2', name: 'Bob' },
        ]),
        Seed.entity(Task, [
          { title: 'T1', assignee: 'm1', reporter: 'm2' },
          { title: 'T2', assignee: 'm1', reporter: 'm2' },
          { title: 'T3', assignee: 'm2', reporter: 'm2' },
        ]),
      ]),
    });

    const def = DataQueryDefinition.create(
      emitDataQueryManifest(ir, prov.bindings).definitions.memberSummary!
    )._unsafeUnwrap();
    const rows = (await queryService.execute(context, def))._unsafeUnwrap().rows;
    expect(rows).toEqual([
      { id: expect.stringMatching(/^rec/), name: 'Alice', assignedCount: 2, reportedCount: 0 },
      { id: expect.stringMatching(/^rec/), name: 'Bob', assignedCount: 1, reportedCount: 3 },
    ]);
  }, 120_000);

  it('provisions zero-string .computed() e.from() dual links, fn.if formula, lookup, and typed p.param query on PGlite', async () => {
    const MemberId = Schema.String.pipe(Schema.brand('MemberId'));
    const MemberBase = Entity('Member', {
      id: MemberId,
      name: Schema.NonEmptyString.pipe(primary),
      hourlyRate: Schema.Int,
    });

    const Task = Entity(
      'Task',
      {
        title: Schema.NonEmptyString.pipe(primary),
        assignee: Schema.optional(MemberId),
        reporter: Schema.optional(MemberId),
        priority: Schema.Literals(['Urgent', 'Normal']),
        hours: Schema.Int,
      },
      { views: (f) => ({ Board: view.kanban(f.priority) }) }
    ).computed((f, e) => ({
      assigneeRate: lookup(e.via('assignee', MemberBase).hourlyRate),
      weightedHours: fn.if(f.priority.eq('Urgent'), f.hours.mul(2), f.hours),
    }));

    const Member = MemberBase.computed((_f, e) => ({
      assignedCount: rollup(e.from(Task, 'assignee').title, 'countall'),
      reportedCount: rollup(e.from(Task, 'reporter').title, 'countall'),
    }));

    const taskRoster = Query.records('taskRoster', {
      from: Task,
      input: Schema.Struct({ priority: Schema.optional(Schema.Literals(['Urgent', 'Normal'])) }),
      select: (f, e) => [f.title, f.weightedHours, e.via('assignee', Member).assignedCount],
      where: (f, _e, p) => [f.priority.eq(p.priority)],
      sort: (f) => [{ field: f.weightedHours, order: 'desc' }],
    });

    const ir = compileDomainSync(
      Model('TypedDualLink', { entities: [Member, Task], queries: [taskRoster] })
    );
    const prov = await provisionDomainToV2({
      ir,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });
    await seedDomainToV2({
      ir,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(Member, [
          { $id: 'm1', name: 'Alice', hourlyRate: 100 },
          { $id: 'm2', name: 'Bob', hourlyRate: 80 },
        ]),
        Seed.entity(Task, [
          { title: 'T1', assignee: 'm1', reporter: 'm2', priority: 'Urgent', hours: 5 },
          { title: 'T2', assignee: 'm1', reporter: 'm2', priority: 'Normal', hours: 3 },
          { title: 'T3', assignee: 'm2', reporter: 'm2', priority: 'Normal', hours: 4 },
        ]),
      ]),
    });

    const def = DataQueryDefinition.create(
      emitDataQueryManifest(ir, prov.bindings).definitions.taskRoster!
    )._unsafeUnwrap();
    const urgentRows = (
      await queryService.execute(context, def, { parameters: { priority: 'Urgent' } })
    )._unsafeUnwrap().rows;
    expect(urgentRows).toEqual([
      {
        id: expect.stringMatching(/^rec/),
        title: 'T1',
        weightedHours: 10,
        assignee_assignedCount: 2,
      },
    ]);
  }, 120_000);

  it('provisions assembleModel with Teable.ref, selfRef, refMany, and downstream computed rollup on PGlite', async () => {
    const Group = Entity('ZGroup', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const Tag = Entity('ZTag', {
      label: Schema.NonEmptyString.pipe(primary),
    });
    const Member = Entity('ZMember', {
      name: Schema.NonEmptyString.pipe(primary),
      group: ref(Group),
      mentor: Schema.optional(selfRef()),
      tags: refMany(Tag),
    });
    const GroupRollups = Group.computed((_f, e) => ({
      memberCount: rollup(e.from(Member, 'group').name, 'countall'),
    }));
    const groupRoster = Query.records('zGroupRoster', {
      from: GroupRollups,
      select: (f) => [f.name, f.memberCount],
      sort: (f) => [{ field: f.name, order: 'asc' }],
    });

    const model = assembleModel('ZeroPlumbLive', [
      { Group, Tag },
      { Member, GroupRollups },
      { groupRoster },
    ]);
    const ir = compileDomainSync(model);
    const prov = await provisionDomainToV2({
      ir,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });
    await seedDomainToV2({
      ir,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(Group, [{ $id: 'g1', name: 'Core' }]),
        Seed.entity(Tag, [{ $id: 't1', label: 'Lead' }]),
        Seed.entity(Member, [
          { $id: 'm1', name: 'Alice', group: 'g1', tags: ['t1'] },
          { $id: 'm2', name: 'Bob', group: 'g1', mentor: 'm1', tags: ['t1'] },
        ]),
      ]),
    });

    const def = DataQueryDefinition.create(
      emitDataQueryManifest(ir, prov.bindings).definitions.zGroupRoster!
    )._unsafeUnwrap();
    const rows = (await queryService.execute(context, def))._unsafeUnwrap().rows;
    expect(rows).toEqual([{ id: expect.stringMatching(/^rec/), name: 'Core', memberCount: 2 }]);
  }, 120_000);

  it('provisions 4-layer interleaved Formula/Rollup + selfRef Rollup chain on PGlite', async () => {
    const Region = Entity('RRegion', {
      name: Schema.NonEmptyString.pipe(primary),
      parent: Schema.optional(selfRef({ relationship: 'manyOne' })),
      quota: Schema.Number,
    });
    const Rep = Entity('RRep', {
      name: Schema.NonEmptyString.pipe(primary),
      region: ref(Region),
    });
    const Deal = Entity('RDeal', {
      title: Schema.NonEmptyString.pipe(primary),
      owner: ref(Rep),
      status: Schema.Literals(['Open', 'Won']),
    });
    const Line = Entity('RLine', {
      name: Schema.NonEmptyString.pipe(primary),
      deal: ref(Deal),
      qty: Schema.Number,
      price: Schema.Number,
    }).computed((f) => ({
      subtotal: expr`${f.qty}*${f.price}`,
    }));

    const DealTotals = Deal.computed((_f, e) => ({
      amount: rollup(e.from(Line, 'deal').subtotal, 'sum'),
    }));
    const DealMetrics = DealTotals.computed((f) => ({
      wonRevenue: expr`IF(${f.status}='Won',${f.amount},0)`,
    }));
    const RepTotals = Rep.computed((_f, e) => ({
      won: rollup(e.from(DealMetrics, 'owner').wonRevenue, 'sum'),
    }));
    const RegionTotals = Region.computed((_f, e) => ({
      won: rollup(e.from(RepTotals, 'region').won, 'sum'),
    }));
    const RegionGroup = RegionTotals.computed((_f, e) => ({
      childWon: rollup(e.from(RegionTotals, 'parent').won, 'sum'),
    }));
    const RegionMetrics = RegionGroup.computed((f) => ({
      totalWon: expr`${f.won}+${f.childWon}`,
    }));

    const regionSummary = Query.records('regionSummary', {
      from: RegionMetrics,
      select: (f) => [f.name, f.won, f.childWon, f.totalWon],
      sort: (f) => [{ field: f.name, order: 'asc' }],
    });

    const model = assembleModel('FourLayerPGlite', [
      { Region, Rep, Deal, Line },
      {
        DealTotals,
        DealMetrics,
        RepTotals,
        RegionTotals,
        RegionGroup,
        RegionMetrics,
        regionSummary,
      },
    ]);
    const ir = compileDomainSync(model);
    const prov = await provisionDomainToV2({
      ir,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });

    await seedDomainToV2({
      ir,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(Region, [
          { $id: 'hq', name: 'APAC', quota: 1000 },
          { $id: 'east', name: 'EastChina', parent: 'hq', quota: 500 },
        ]),
        Seed.entity(Rep, [{ $id: 'rep1', name: 'Lin', region: 'east' }]),
        Seed.entity(Deal, [
          { $id: 'd1', title: 'WonDeal', owner: 'rep1', status: 'Won' },
          { $id: 'd2', title: 'OpenDeal', owner: 'rep1', status: 'Open' },
        ]),
        Seed.entity(Line, [
          { name: 'L1', deal: 'd1', qty: 2, price: 150 },
          { name: 'L2', deal: 'd2', qty: 1, price: 999 },
        ]),
      ]),
    });

    const def = DataQueryDefinition.create(
      emitDataQueryManifest(ir, prov.bindings).definitions.regionSummary!
    )._unsafeUnwrap();
    const rows = (await queryService.execute(context, def))._unsafeUnwrap().rows;
    expect(rows).toEqual([
      { id: expect.stringMatching(/^rec/), name: 'APAC', won: 0, childWon: 300, totalWon: 300 },
      {
        id: expect.stringMatching(/^rec/),
        name: 'EastChina',
        won: 300,
        childWon: 0,
        totalWon: 300,
      },
    ]);
  }, 120_000);

  it('provisions displayName & label(), runs optional-select Query.all + .average(), and executes optional-param DataQuery with {} on PGlite', async () => {
    const LeadStage = Schema.Literals(['New', 'Qualified', 'Won']);
    const Lead = Entity(
      'Lead',
      {
        title: Schema.NonEmptyString.pipe(primary, label('线索标题')),
        stage: LeadStage.pipe(label('阶段')),
        amount: Schema.Number.pipe(label('预估金额')),
      },
      { displayName: '销售线索' }
    ).computed((f) => ({
      weighted: fn.if(f.stage.eq('Won'), f.amount, f.amount.mul(0.5)),
    }));

    const queries = Query.all({ leads: Lead });
    const filteredLeads = Query.records('filteredLeads', {
      from: Lead,
      input: Schema.Struct({
        stage: Schema.optional(LeadStage),
        minAmount: Schema.optional(Schema.Number),
        unusedFilter: Schema.optional(Schema.String),
      }),
      where: (f, _e, p) => [f.stage.eq(p.stage), f.amount.gteParam('minAmount')],
      sort: (f) => [{ field: f.amount, order: 'desc' }],
    });
    const leadStats = Query.aggregate('leadStats', {
      from: Lead,
      metrics: (f) => ({ avgAmount: f.amount.average(), count: count() }),
    });

    const model = assembleModel('PGlitePhase2', [{ Lead, queries, filteredLeads, leadStats }]);
    const ir = compileDomainSync(model);
    const prov = await provisionDomainToV2({
      ir,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });

    expect(prov.bindings.entities.Lead?.displayName).toBe('销售线索');
    const leadTable = prov.tables[0]!;
    expect(leadTable.name().toString()).toBe('销售线索');
    expect(leadTable.getFields().map((f) => f.name().toString())).toEqual(
      expect.arrayContaining(['线索标题', '阶段', '预估金额', 'weighted'])
    );

    await seedDomainToV2({
      ir,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(Lead, [
          { title: 'Alpha', stage: 'New', amount: 100 },
          { title: 'Beta', stage: 'Won', amount: 300 },
        ]),
      ]),
    });

    const emitted = emitDataQueryManifest(ir, prov.bindings);

    // 1. Optional params omitted completely ({}) -> must NOT throw data_query.missing_parameter!
    const filteredDef = DataQueryDefinition.create(
      emitted.definitions.filteredLeads!
    )._unsafeUnwrap();
    expect((await queryService.validate(context, filteredDef)).isOk()).toBe(true);
    const allFilteredRes = await queryService.execute(context, filteredDef, { parameters: {} });
    expect(allFilteredRes.isOk()).toBe(true);
    expect(allFilteredRes._unsafeUnwrap().rows).toHaveLength(2);

    const wonOnlyRes = await queryService.execute(context, filteredDef, {
      parameters: { stage: 'Won', minAmount: 200 },
    });
    expect(wonOnlyRes.isOk()).toBe(true);
    expect(wonOnlyRes._unsafeUnwrap().rows).toEqual([
      {
        id: expect.stringMatching(/^rec/),
        title: 'Beta',
        stage: 'Won',
        amount: 300,
        weighted: 300,
      },
    ]);

    // 2. Query.all auto-selects all base + computed fields
    const leadsDef = DataQueryDefinition.create(emitted.definitions.leads!)._unsafeUnwrap();
    const leadsRows = (await queryService.execute(context, leadsDef))._unsafeUnwrap().rows;
    expect(leadsRows).toHaveLength(2);
    expect(leadsRows.map((r) => Number(r.weighted)).sort((a, b) => a - b)).toEqual([50, 300]);

    // 3. .average() aggregate works end-to-end
    const statsDef = DataQueryDefinition.create(emitted.definitions.leadStats!)._unsafeUnwrap();
    const statsRows = (await queryService.execute(context, statsDef))._unsafeUnwrap().rows;
    expect(statsRows[0]).toMatchObject({ avgAmount: 200, count: 2 });
  }, 120_000);

  it('executes Day-2 safe breaking deletions via applyDomainPlanToV2({ allowBreaking: true }) without ghost bindings or errored fields', async () => {
    const Category = Entity('Category', {
      name: Schema.NonEmptyString.pipe(primary, label('分类名称')),
      budget: Schema.Number.pipe(label('预算')),
    });
    const TaskV1 = Entity('Task', {
      title: Schema.NonEmptyString.pipe(primary, label('任务标题')),
      amount: Schema.Number.pipe(label('费用')),
      category: ref(Category, { relationship: 'manyOne' }),
    }).computed((f, e) => ({
      categoryName: lookup(e.via('category', Category).name).label('所属分类'),
      overBudget: fn.if(f.amount.gt(100), 'Over', 'Ok').label('超预算'),
    }));
    const CategoryWithRollup = Category.computed((_f, e) => ({
      taskTotal: rollup(e.from(TaskV1, 'category').amount, 'sum').label('任务总额'),
    }));

    const v1Ir = compileDomainSync(
      Model('Day2BreakingPGlite', { entities: [CategoryWithRollup, TaskV1] })
    );
    const v1Prov = await provisionDomainToV2({
      ir: v1Ir,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });
    expect(
      v1Prov.tables
        .find((t) => t.name().toString() === 'Category')
        ?.getFields()
        .map((f) => f.name().toString())
    ).toContain('任务总额');

    await seedDomainToV2({
      ir: v1Ir,
      bindings: v1Prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(CategoryWithRollup, [{ $id: 'cat1', name: 'Cloud', budget: 500 }]),
        Seed.entity(TaskV1, [{ title: 'Server', amount: 150, category: 'cat1' }]),
      ]),
    });

    // Day-2: remove Category entity and all Task references/computed fields + add note field
    const TaskV2 = Entity('Task', {
      title: Schema.NonEmptyString.pipe(primary, label('任务标题')),
      amount: Schema.Number.pipe(label('费用')),
      note: Schema.optional(Schema.String.pipe(label('备注'))),
    });
    const allTasks = Query.all({ tasks: TaskV2 });
    const v2Ir = compileDomainSync(
      Model('Day2BreakingPGlite', { entities: [TaskV2], queries: [allTasks.tasks] })
    );

    await expect(
      applyDomainPlanToV2({
        ir: v2Ir,
        prevBindings: v1Prov.bindings,
        baseId: testContainer.baseId.toString(),
        commandBus,
        context,
        tableRepository: testContainer.tableRepository,
        allowBreaking: false,
      })
    ).rejects.toThrow(/--allow-breaking/);

    const applied = await applyDomainPlanToV2({
      ir: v2Ir,
      prevBindings: v1Prov.bindings,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
      tableRepository: testContainer.tableRepository,
      allowBreaking: true,
    });

    expect(applied.deletedFields).toBe(3);
    expect(applied.deletedEntities).toBe(1);
    expect(Object.keys(applied.bindings.entities)).toEqual(['Task']);
    expect(Object.keys(applied.bindings.entities.Task!.fields).sort()).toEqual([
      'amount',
      'note',
      'title',
    ]);

    const taskTableId = TableId.create(applied.bindings.entities.Task!.tableId)._unsafeUnwrap();
    const taskTable = (
      await testContainer.tableRepository.findOne(context, TableByIdSpec.create(taskTableId))
    )._unsafeUnwrap();
    expect(
      taskTable
        .getFields()
        .map((f) => f.name().toString())
        .sort()
    ).toEqual(['任务标题', '备注', '费用']);
    expect(taskTable.getFields().every((f) => !f.hasError().isError())).toBe(true);

    const oldCategoryId = TableId.create(
      v1Prov.bindings.entities.Category!.tableId
    )._unsafeUnwrap();
    const catLookup = await testContainer.tableRepository.findOne(
      context,
      TableByIdSpec.create(oldCategoryId)
    );
    expect(catLookup.isErr()).toBe(true);

    const emitted = emitDataQueryManifest(v2Ir, applied.bindings);
    const taskQueryDef = DataQueryDefinition.create(emitted.definitions.tasks!)._unsafeUnwrap();
    const rows = (await queryService.execute(context, taskQueryDef))._unsafeUnwrap().rows;
    expect(rows).toEqual([
      expect.objectContaining({
        title: 'Server',
        amount: 150,
      }),
    ]);
  }, 120_000);

  it('provisions two-way links, forward lookup, inverse rollup, and dependent formulas in 1 CreateTablesCommand and 0 CreateFieldCommands', async () => {
    const Account = Entity('Account', {
      name: Schema.NonEmptyString.pipe(primary, label('Account Name')),
      tier: Schema.Literals(['Free', 'Pro', 'Enterprise']).pipe(label('Tier')),
      orderCount: Schema.Int.pipe(rollup('orders', 'amount', 'countall')),
      totalSpend: Schema.Number.pipe(rollup('orders', 'amount', 'sum')),
      netSpend: Schema.Number.pipe(formula('{totalSpend} * 0.9')),
    });
    const Order = Entity('Order', {
      title: Schema.NonEmptyString.pipe(primary, label('Order')),
      amount: Schema.Number.pipe(label('Amount')),
      account: ref(Account, { relationship: 'manyOne' }),
      accountTier: Schema.String.pipe(lookup('account', 'tier')),
      tierSummary: Schema.String.pipe(formula('CONCATENATE({accountTier}, "-", {title})')),
    });

    const { accounts: AccountQuery, orders: OrderQuery } = Query.all({
      accounts: Account,
      orders: Order,
    });
    const ir = compileDomainSync(
      Model('SingleBatchComputedPGlite', {
        entities: [Account, Order],
        queries: [AccountQuery, OrderQuery],
      })
    );

    const originalExecute = commandBus.execute.bind(commandBus);
    const cmdNames: string[] = [];
    const spy = vi.spyOn(commandBus, 'execute').mockImplementation((ctx, cmd) => {
      const name = typeof cmd === 'object' && cmd !== null ? cmd.constructor.name : undefined;
      cmdNames.push(name ?? '?');
      return originalExecute(ctx, cmd);
    });

    let prov: Awaited<ReturnType<typeof provisionDomainToV2>>;
    try {
      prov = await provisionDomainToV2({
        ir,
        baseId: testContainer.baseId.toString(),
        commandBus,
        context,
      });
    } finally {
      spy.mockRestore();
    }

    expect(cmdNames.filter((n) => n === 'CreateTablesCommand')).toHaveLength(1);
    expect(cmdNames.filter((n) => n === 'CreateFieldCommand')).toHaveLength(0);

    await seedDomainToV2({
      ir,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(Account, [{ $id: 'a1', name: 'Acme', tier: 'Enterprise' }]),
        Seed.entity(Order, [
          { title: 'O1', amount: 100, account: 'a1' },
          { title: 'O2', amount: 200, account: 'a1' },
        ]),
      ]),
    });

    const emitted = emitDataQueryManifest(ir, prov.bindings);
    const accountRows = (
      await queryService.execute(
        context,
        DataQueryDefinition.create(emitted.definitions.accounts!)._unsafeUnwrap()
      )
    )._unsafeUnwrap().rows;
    const orderRows = (
      await queryService.execute(
        context,
        DataQueryDefinition.create(emitted.definitions.orders!)._unsafeUnwrap()
      )
    )._unsafeUnwrap().rows;

    expect(accountRows).toEqual([
      expect.objectContaining({
        name: 'Acme',
        tier: 'Enterprise',
        orderCount: 2,
        totalSpend: 300,
        netSpend: 270,
      }),
    ]);
    expect(orderRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: 'O1',
          amount: 100,
          accountTier: ['Enterprise'],
          tierSummary: 'Enterprise-O1',
        }),
        expect.objectContaining({
          title: 'O2',
          amount: 200,
          accountTier: ['Enterprise'],
          tierSummary: 'Enterprise-O2',
        }),
      ])
    );
  }, 120_000);

  it('provisions two-stage DealBase -> Deal.computed filtered rollup and M02 nested AND/OR view filter into real PGlite', async () => {
    const AccountBase = Entity('AccountE01', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const DealBase = Entity('DealE01', {
      title: Schema.NonEmptyString.pipe(primary),
      account: ref(AccountBase),
      stage: select(['Discovery', 'Proposal', 'ClosedWon', 'ClosedLost']),
      amount: Schema.Number.pipe(formatting({ type: 'currency', symbol: '$', precision: 2 })),
    });
    const Deal = DealBase.computed((f) => ({
      weightedAmount: fn.if(f.stage.eq('ClosedWon'), f.amount, f.amount.mul(0.5)),
    }));
    const Account = AccountBase.computed((_f, e) => ({
      wonRevenue: rollup(e.from(DealBase, 'account').amount, 'sum', {
        filter: [{ field: 'stage', operator: 'is', value: 'ClosedWon' }],
      }).pipe(formatting({ type: 'currency', symbol: '$', precision: 2 })),
    }));
    const Task = Entity(
      'TaskM02',
      {
        Title: Schema.NonEmptyString.pipe(primary),
        Status: select(['Todo', 'Doing', 'Done']),
        Priority: select(['Low', 'Medium', 'High']),
        Tags: Schema.Array(Schema.Literals(['Urgent', 'Backend', 'UI'])),
        Points: Schema.Number,
      },
      {
        views: {
          CriticalOpen: view.grid({
            filter: (f) => ({
              conjunction: 'and',
              filterSet: [
                f.Status.neq('Done'),
                {
                  conjunction: 'or',
                  filterSet: [f.Tags.hasAnyOf(['Urgent']), f.Priority.eq('High')],
                },
              ],
            }),
            sort: [{ field: 'Points', order: 'desc' }],
          }),
        },
      }
    );

    const accountsQ = Query.records('accountsE01', { from: Account });
    const seeds = Seed.dataset([
      Seed.entity(Account, [
        { $id: 'a1', name: 'Acme' },
        { $id: 'a2', name: 'Globex' },
      ]),
      Seed.entity(Deal, [
        { $id: 'd1', title: 'D1', account: Seed.ref('a1'), stage: 'ClosedWon', amount: 40000 },
        { $id: 'd2', title: 'D2', account: Seed.ref('a1'), stage: 'ClosedWon', amount: 35000 },
        { $id: 'd3', title: 'D3', account: Seed.ref('a1'), stage: 'Proposal', amount: 60000 },
        { $id: 'd4', title: 'D4', account: Seed.ref('a2'), stage: 'ClosedWon', amount: 28000 },
        { $id: 'd5', title: 'D5', account: Seed.ref('a2'), stage: 'ClosedLost', amount: 12000 },
      ]),
      Seed.entity(Task, [
        { Title: 'Fix Auth', Status: 'Doing', Priority: 'High', Tags: ['Backend'], Points: 8 },
        {
          Title: 'Hotfix DB',
          Status: 'Todo',
          Priority: 'Low',
          Tags: ['Urgent', 'Backend'],
          Points: 13,
        },
        { Title: 'Ship UI', Status: 'Done', Priority: 'High', Tags: ['Urgent', 'UI'], Points: 21 },
        { Title: 'Docs Tune', Status: 'Todo', Priority: 'Low', Tags: ['UI'], Points: 3 },
        { Title: 'Cache Bug', Status: 'Todo', Priority: 'High', Tags: ['Urgent'], Points: 5 },
        { Title: 'Old Cleanup', Status: 'Done', Priority: 'Medium', Tags: ['Backend'], Points: 2 },
      ]),
    ]);

    const ir = compileDomainSync(
      assembleModel('E01M02Pglite', [{ Account, Deal, Task, accountsQ, seeds }])
    );
    const prov = await provisionDomainToV2({
      ir,
      baseId: testContainer.baseId.toString(),
      commandBus,
      context,
    });
    await seedDomainToV2({ ir, bindings: prov.bindings, seeds, commandBus, context });
    await testContainer.processOutbox();

    const emitted = emitDataQueryManifest(ir, prov.bindings);
    const accRows = (
      await queryService.execute(
        context,
        DataQueryDefinition.create(emitted.definitions.accountsE01!)._unsafeUnwrap()
      )
    )._unsafeUnwrap().rows;
    expect(accRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Acme', wonRevenue: 75000 }),
        expect.objectContaining({ name: 'Globex', wonRevenue: 28000 }),
      ])
    );

    const taskIr = ir.entities.find((e) => e.name === 'TaskM02')!;
    const gridDef = taskIr.views.find((v) => v.name === 'CriticalOpen')!;
    const taskBinding = prov.bindings.entities.TaskM02!;
    const viewCmd = CreateViewCommand.create(
      buildV2CreateViewCommandInput(
        taskBinding.tableId,
        'CriticalOpenCheck',
        { _kind: 'RichView', type: 'grid', filter: gridDef.filter, sort: gridDef.sort },
        taskBinding,
        'TaskM02'
      )
    )._unsafeUnwrap();
    const viewRes = await commandBus.execute<
      CreateViewCommand,
      {
        table: {
          views(): ReadonlyArray<{ id(): { toString(): string }; name(): { toString(): string } }>;
        };
      }
    >(context, viewCmd);
    expect(viewRes.isOk()).toBe(true);
    const createdViewId = viewRes
      ._unsafeUnwrap()
      .table.views()
      .find((v) => v.name().toString() === 'CriticalOpenCheck')!
      .id()
      .toString();

    const queryBus = testContainer.container.resolve<IQueryBus>(v2CoreTokens.queryBus);
    const listRes = await queryBus.execute<ListTableRecordsQuery, ListTableRecordsResult>(
      context,
      ListTableRecordsQuery.create({
        tableId: taskBinding.tableId,
        viewId: createdViewId,
        fieldKeyType: 'id',
      })._unsafeUnwrap()
    );
    expect(listRes.isOk()).toBe(true);
    const orderedTitles = listRes
      ._unsafeUnwrap()
      .records.map((r) => r.fields[taskBinding.fields.Title!]);
    expect(orderedTitles).toEqual(['Hotfix DB', 'Fix Auth', 'Cache Bug']);
  }, 120_000);
});
