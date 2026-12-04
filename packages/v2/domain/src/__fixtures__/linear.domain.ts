import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import * as Teable from '../core';

export const MemberId = Schema.String.pipe(Schema.brand('MemberId'));
export const TeamId = Schema.String.pipe(Schema.brand('TeamId'));
export const CycleId = Schema.String.pipe(Schema.brand('CycleId'));
export const ProjectId = Schema.String.pipe(Schema.brand('ProjectId'));
export const MilestoneId = Schema.String.pipe(Schema.brand('MilestoneId'));
export const LabelId = Schema.String.pipe(Schema.brand('LabelId'));
export const IssueId = Schema.String.pipe(Schema.brand('IssueId'));
export const CommentId = Schema.String.pipe(Schema.brand('CommentId'));
export const TimeLogId = Schema.String.pipe(Schema.brand('TimeLogId'));
export const ReleaseId = Schema.String.pipe(Schema.brand('ReleaseId'));
export const IncidentId = Schema.String.pipe(Schema.brand('IncidentId'));

export const MemberRole = Schema.Literals(['Admin', 'Member', 'Lead']);
export const CycleStatus = Schema.Literals(['Upcoming', 'Active', 'Completed']);
export const ProjectHealth = Schema.Literals(['OnTrack', 'AtRisk', 'OffTrack']);
export const IssuePriority = Schema.Literals(['Urgent', 'High', 'Medium', 'Low']);
export const IssueStatus = Schema.Literals([
  'Backlog',
  'Todo',
  'InProgress',
  'Blocked',
  'InReview',
  'Done',
]);
export const IncidentSeverity = Schema.Literals(['Sev1', 'Sev2', 'Sev3']);

export const Member = Teable.Entity('Member', {
  id: MemberId,
  name: Schema.NonEmptyString.pipe(Teable.primary),
  email: Schema.NonEmptyString,
  role: MemberRole,
});

export const Team = Teable.Entity('Team', {
  id: TeamId,
  name: Schema.NonEmptyString.pipe(Teable.primary),
  key: Schema.NonEmptyString,
}).computed((_f, e) => ({
  issueCount: Teable.rollup(e.from(Issue, 'team').title, 'countall'),
}));

export const Cycle = Teable.Entity('Cycle', {
  id: CycleId,
  title: Schema.NonEmptyString.pipe(Teable.primary),
  startDate: Schema.DateFromString,
  endDate: Schema.DateFromString,
  status: CycleStatus,
}).computed((_f, e) => ({
  issueCount: Teable.rollup(e.from(Issue, 'cycle').title, 'countall'),
  totalPoints: Teable.rollup(e.from(Issue, 'cycle').points, 'sum'),
}));

export const Project = Teable.Entity('Project', {
  id: ProjectId,
  name: Schema.NonEmptyString.pipe(Teable.primary),
  health: ProjectHealth,
}).computed((_f, e) => ({
  issueCount: Teable.rollup(e.from(Issue, 'project').title, 'countall'),
}));

export const Milestone = Teable.Entity('Milestone', {
  id: MilestoneId,
  title: Schema.NonEmptyString.pipe(Teable.primary),
  project: ProjectId,
  dueDate: Schema.DateFromString,
  done: Schema.Boolean,
});

export const Label = Teable.Entity('Label', {
  id: LabelId,
  name: Schema.NonEmptyString.pipe(Teable.primary),
  color: Schema.String,
});

export const Issue = Teable.Entity(
  'Issue',
  {
    id: IssueId,
    title: Schema.NonEmptyString.pipe(Teable.primary),
    description: Schema.optional(Schema.String).pipe(Teable.longText),
    team: TeamId,
    cycle: Schema.optional(CycleId),
    project: Schema.optional(ProjectId),
    assignee: Schema.optional(MemberId),
    parentIssue: Schema.optional(IssueId),
    labels: Schema.optional(Schema.Array(LabelId)),
    priority: IssuePriority,
    status: IssueStatus,
    points: Schema.Int,
  },
  { views: (f) => ({ Board: Teable.view.kanban(f.status) }) }
).computed((f, e) => ({
  priorityScore: Teable.fn.if(
    f.priority.eq('Urgent'),
    f.points.mul(4),
    Teable.fn.if(f.priority.eq('High'), f.points.mul(2), f.points)
  ),
  loggedHours: Teable.rollup(e.from(TimeLog, 'issue').hours, 'sum'),
  commentCount: Teable.rollup(e.from(Comment, 'issue').body, 'countall'),
}));

export const Comment = Teable.Entity('Comment', {
  id: CommentId,
  body: Schema.NonEmptyString.pipe(Teable.primary, Teable.longText),
  issue: IssueId,
  author: MemberId,
});

export const TimeLog = Teable.Entity('TimeLog', {
  id: TimeLogId,
  summary: Schema.NonEmptyString.pipe(Teable.primary),
  issue: IssueId,
  member: MemberId,
  hours: Schema.Number,
});

export const Release = Teable.Entity('Release', {
  id: ReleaseId,
  version: Schema.NonEmptyString.pipe(Teable.primary),
  project: ProjectId,
  released: Schema.Boolean,
});

export const Incident = Teable.Entity('Incident', {
  id: IncidentId,
  title: Schema.NonEmptyString.pipe(Teable.primary),
  severity: IncidentSeverity,
  issue: Schema.optional(IssueId),
  resolved: Schema.Boolean,
});

export const LinearAuth = Teable.Auth.identity({
  providers: ['emailOtp', 'google'],
  profile: Member,
  attribution: [Issue, Comment],
});

export const LeadOrAdmin = Teable.Middleware.role('LeadOrAdmin', ['Lead', 'Admin']);

// 10 Structured Queries
export const backlogIssues = Teable.Query.records('backlogIssues', {
  from: Issue,
  select: (f, e) => [
    f.title,
    f.priority,
    f.points,
    f.priorityScore,
    e.via('team', Team).name,
    e.via('team', Team).key,
  ],
  where: (f) => [f.status.eq('Backlog')],
  sort: (f) => [{ field: f.points, order: 'desc' }],
});

export const issuesByStatus = Teable.Query.aggregate('issuesByStatus', {
  from: Issue,
  groupBy: (f) => [f.status],
  metrics: (f) => ({ totalPoints: f.points.sum(), issueCount: Teable.count() }),
});

export const issuesByPriority = Teable.Query.aggregate('issuesByPriority', {
  from: Issue,
  groupBy: (f) => [f.priority],
  metrics: (f) => ({ totalPoints: f.points.sum(), issueCount: Teable.count() }),
});

export const activeCycleIssues = Teable.Query.records('activeCycleIssues', {
  from: Issue,
  input: Schema.Struct({ teamKey: Schema.optional(Schema.String) }),
  select: (f, e) => [
    f.title,
    f.status,
    f.priority,
    f.points,
    f.priorityScore,
    f.loggedHours,
    f.commentCount,
    e.via('cycle', Cycle).title,
    e.via('team', Team).name,
    e.via('team', Team).key,
  ],
  where: (_f, e, p) => [
    e.via('cycle', Cycle).status.eq('Active'),
    e.via('team', Team).key.eq(p.teamKey),
  ],
  sort: (f) => [{ field: f.priorityScore, order: 'desc' }],
});

export const projectOverview = Teable.Query.records('projectOverview', {
  from: Project,
  select: (f) => [f.name, f.health, f.issueCount],
});

export const openIncidents = Teable.Query.records('openIncidents', {
  from: Incident,
  select: (f) => [f.title, f.severity, f.resolved],
  where: (f) => [f.resolved.eq(false)],
});

export const blockedIssues = Teable.Query.records('blockedIssues', {
  from: Issue,
  select: (f, e) => [
    f.title,
    f.priority,
    f.points,
    e.via('assignee', Member).name,
    e.via('team', Team).name,
    e.via('team', Team).key,
  ],
  where: (f) => [f.status.eq('Blocked')],
});

export const memberWorkload = Teable.Query.records('memberWorkload', {
  from: TimeLog,
  select: (f, e) => [f.summary, f.hours, e.via('member', Member).name, e.via('issue', Issue).title],
});

export const releaseReadiness = Teable.Query.records('releaseReadiness', {
  from: Release,
  select: (f, e) => [
    f.version,
    f.released,
    e.via('project', Project).name,
    e.via('project', Project).health,
    e.via('project', Project).issueCount,
  ],
});

export const issueActivity = Teable.Query.records('issueActivity', {
  from: Comment,
  select: (f, e) => [
    f.body,
    e.via('issue', Issue).title,
    e.via('issue', Issue).status,
    e.via('author', Member).name,
  ],
});

// Errors & Commands
export class BlockedIssueCannotComplete extends Schema.TaggedError<BlockedIssueCannotComplete>()(
  'BlockedIssueCannotComplete',
  { issueId: IssueId, title: Schema.String }
) {
  override get message(): string {
    return `Blocked issue "${this.title}" (${this.issueId}) cannot move directly to Done.`;
  }
}

export class UnauthorizedActor extends Schema.TaggedError<UnauthorizedActor>()(
  'UnauthorizedActor',
  { actorId: Teable.UserIdSchema, action: Schema.String }
) {
  override get message(): string {
    return `Actor "${this.actorId}" is not authorized to ${this.action}.`;
  }
}

export const IssueStatusTransitioned = Teable.Event.domain('IssueStatusTransitioned', Issue);
export const Sev1IncidentOpened = Teable.Event.recordMatches(
  'Sev1IncidentOpened',
  Incident,
  (f) => [f.severity.eq('Sev1'), f.resolved.eq(false)]
);

export const createIssue = Teable.Command.create('createIssue', {
  target: Issue,
  input: Schema.Struct({
    title: Schema.NonEmptyString,
    description: Schema.optional(Schema.String),
    team: TeamId,
    cycle: Schema.optional(CycleId),
    project: Schema.optional(ProjectId),
    assignee: Schema.optional(MemberId),
    parentIssue: Schema.optional(IssueId),
    labels: Schema.optional(Schema.Array(LabelId)),
    priority: IssuePriority,
    status: IssueStatus,
    points: Schema.Int,
  }),
  auth: Teable.Auth.required(LinearAuth),
  decide: (ctx, input) =>
    Effect.gen(function* () {
      const created = yield* ctx.insert(Issue, input);
      yield* ctx.emit('IssueCreated', { id: created.id, title: input.title });
      return created;
    }),
});

export const transitionIssueStatus = Teable.Command.custom('transitionIssueStatus', {
  target: Issue,
  middleware: [LeadOrAdmin],
  auth: Teable.Auth.role(LinearAuth, ['Lead', 'Admin']),
  rejects: [BlockedIssueCannotComplete, UnauthorizedActor],
  input: Schema.Struct({
    id: IssueId,
    status: IssueStatus,
  }),
  decide: (ctx, input) =>
    Effect.gen(function* () {
      const existing = yield* ctx.load(Issue, input.id);
      if (!existing) {
        return yield* Effect.fail(
          new UnauthorizedActor({ actorId: ctx.actor.userId, action: `find issue ${input.id}` })
        );
      }
      if (existing.status === 'Blocked' && input.status === 'Done') {
        return yield* Effect.fail(
          new BlockedIssueCannotComplete({
            issueId: input.id,
            title: String(existing.title ?? input.id),
          })
        );
      }
      const updated = yield* ctx.patch(Issue, input.id, { status: input.status });
      yield* ctx.emit(IssueStatusTransitioned, {
        id: input.id,
        previousStatus: existing.status,
        status: input.status,
      });
      return updated;
    }),
});

export const logTime = Teable.Command.create('logTime', {
  target: TimeLog,
  input: Schema.Struct({
    summary: Schema.NonEmptyString,
    issue: IssueId,
    member: MemberId,
    hours: Schema.Number.pipe(Schema.check(Schema.isGreaterThan(0))),
  }),
  auth: Teable.Auth.required(LinearAuth),
  decide: (ctx, input) =>
    Effect.gen(function* () {
      const created = yield* ctx.insert(TimeLog, input);
      yield* ctx.emit('TimeLogged', { id: created.id, issue: input.issue, hours: input.hours });
      return created;
    }),
});

export const declareIncident = Teable.Command.create('declareIncident', {
  target: Incident,
  input: Schema.Struct({
    title: Schema.NonEmptyString,
    severity: IncidentSeverity,
    issue: Schema.optional(IssueId),
    resolved: Schema.optional(Schema.Boolean),
  }),
  auth: Teable.Auth.required(LinearAuth),
  decide: (ctx, input) =>
    Effect.gen(function* () {
      const created = yield* ctx.insert(Incident, {
        ...input,
        resolved: input.resolved ?? false,
      });
      yield* ctx.emit('IncidentDeclared', {
        id: created.id,
        severity: input.severity,
        title: input.title,
      });
      return created;
    }),
});

export const IncidentEscalated = Teable.Event.domain(
  'IncidentEscalated',
  Incident,
  Schema.Struct({ incidentId: IncidentId, severity: IncidentSeverity })
);

export const NotifySev1Incident = Teable.Workflow.on(
  'NotifySev1Incident',
  Sev1IncidentOpened,
  [
    Teable.Workflow.sendEmail({
      to: 'oncall@acme.com',
      subject: 'SEV-1 Incident Declared in LinearOS',
      body: 'A critical SEV-1 incident requires immediate triage.',
    }),
  ],
  { emits: [IncidentEscalated], async: true }
);

export const WeeklyCycleDigest = Teable.Routine.schedule('WeeklyCycleDigest', {
  cron: '0 9 * * 1',
  reads: [activeCycleIssues, issuesByStatus, blockedIssues, openIncidents],
  commands: [transitionIssueStatus],
  goal: 'Summarize weekly cycle velocity, blocked issues, and open incidents.',
});

export const linearSeeds = Teable.Seed.dataset([
  Teable.Seed.entity(Member, [
    { $id: 'm_elena', name: 'Elena Vance', email: 'elena@linearos.dev', role: 'Lead' },
    { $id: 'm_marcus', name: 'Marcus Chen', email: 'marcus@linearos.dev', role: 'Admin' },
    { $id: 'm_sam', name: 'Sam Patel', email: 'sam@linearos.dev', role: 'Member' },
  ]),
  Teable.Seed.entity(Team, [
    { $id: 't_core', name: 'Core Platform', key: 'CORE' },
    { $id: 't_prod', name: 'Product Experience', key: 'PROD' },
  ]),
  Teable.Seed.entity(Cycle, [
    {
      $id: 'c_14',
      title: 'Cycle 14 · Q4 Foundation',
      startDate: '2026-11-10',
      endDate: '2026-11-24',
      status: 'Active',
    },
    {
      $id: 'c_15',
      title: 'Cycle 15 · Scale & Sync',
      startDate: '2026-11-25',
      endDate: '2026-12-08',
      status: 'Upcoming',
    },
  ]),
  Teable.Seed.entity(Project, [
    { $id: 'p_v2', name: 'v2 Domain Engine', health: 'OnTrack' },
    { $id: 'p_sync', name: 'Realtime Sync Plane', health: 'AtRisk' },
  ]),
  Teable.Seed.entity(Milestone, [
    {
      $id: 'ms_1',
      title: 'AST Self-Link Support',
      project: 'p_v2',
      dueDate: '2026-11-18',
      done: true,
    },
    {
      $id: 'ms_2',
      title: 'DataQuery v5 Multi-Joins',
      project: 'p_v2',
      dueDate: '2026-11-23',
      done: false,
    },
    {
      $id: 'ms_3',
      title: 'Offline Queue Reconciliation',
      project: 'p_sync',
      dueDate: '2026-12-02',
      done: false,
    },
  ]),
  Teable.Seed.entity(Label, [
    { $id: 'l_bug', name: 'bug', color: '#ef4444' },
    { $id: 'l_perf', name: 'performance', color: '#3b82f6' },
    { $id: 'l_sec', name: 'security', color: '#f59e0b' },
    { $id: 'l_dx', name: 'dx', color: '#10b981' },
  ]),
  Teable.Seed.entity(Issue, [
    {
      $id: 'i_gateway',
      title: 'Ship v2 domain auth gateway',
      description: 'Unified OTP and Google OAuth manifest emitter with role guards.',
      team: 't_core',
      cycle: 'c_14',
      project: 'p_v2',
      assignee: 'm_elena',
      labels: ['l_sec', 'l_dx'],
      priority: 'Urgent',
      status: 'InProgress',
      points: 8,
    },
    {
      $id: 'i_refresh',
      title: 'Fix OAuth token refresh race condition',
      description: 'Blocked pending upstream IdP key rotation verification.',
      team: 't_core',
      cycle: 'c_14',
      project: 'p_v2',
      assignee: 'm_sam',
      parentIssue: 'i_gateway',
      labels: ['l_bug', 'l_sec'],
      priority: 'High',
      status: 'Blocked',
      points: 5,
    },
    {
      $id: 'i_rollup',
      title: 'Verify multi-rollup outbox batching',
      description: 'Ensure sum and countall recompute atomically in single transaction.',
      team: 't_core',
      cycle: 'c_14',
      project: 'p_v2',
      assignee: 'm_marcus',
      parentIssue: 'i_gateway',
      labels: ['l_perf'],
      priority: 'High',
      status: 'Todo',
      points: 5,
    },
    {
      $id: 'i_kanban',
      title: 'Polish Kanban drag-and-transition states',
      description: 'Show clear error banner when BlockedIssueCannotComplete triggers.',
      team: 't_prod',
      cycle: 'c_14',
      project: 'p_v2',
      assignee: 'm_elena',
      labels: ['l_dx'],
      priority: 'Medium',
      status: 'InReview',
      points: 3,
    },
    {
      $id: 'i_schema',
      title: 'Topological seeder two-pass self-links',
      description: 'Completed initial pass with PGlite verification.',
      team: 't_core',
      cycle: 'c_14',
      project: 'p_v2',
      assignee: 'm_marcus',
      labels: ['l_dx'],
      priority: 'Medium',
      status: 'Done',
      points: 3,
    },
    {
      $id: 'i_sync_lag',
      title: 'Reduce WebSocket delta fanout tail latency',
      description: 'Optimize subscription batching under spike load.',
      team: 't_core',
      cycle: 'c_15',
      project: 'p_sync',
      assignee: 'm_sam',
      labels: ['l_perf'],
      priority: 'High',
      status: 'Todo',
      points: 5,
    },
    {
      $id: 'i_audit',
      title: 'Export immutable compliance audit stream',
      description: 'Backlog item scoped for upcoming enterprise release.',
      team: 't_prod',
      project: 'p_sync',
      assignee: 'm_marcus',
      labels: ['l_sec'],
      priority: 'Low',
      status: 'Backlog',
      points: 2,
    },
    {
      $id: 'i_cli_watch',
      title: 'Add watch mode to domain CLI check',
      description: 'Incremental TypeScript + AST diagnostics on save.',
      team: 't_prod',
      project: 'p_v2',
      assignee: 'm_sam',
      labels: ['l_dx'],
      priority: 'Low',
      status: 'Backlog',
      points: 2,
    },
  ]),
  Teable.Seed.entity(Comment, [
    {
      body: 'Confirmed Phase B rollup batching passes PGlite.',
      issue: 'i_gateway',
      author: 'm_marcus',
    },
    {
      body: 'Added google + emailOtp login-config assertions.',
      issue: 'i_gateway',
      author: 'm_elena',
    },
    { body: 'Still waiting on staging IdP rotation ticket.', issue: 'i_refresh', author: 'm_sam' },
    {
      body: 'Kanban status select wires straight to transitionIssueStatus.',
      issue: 'i_kanban',
      author: 'm_elena',
    },
  ]),
  Teable.Seed.entity(TimeLog, [
    {
      summary: 'Auth manifest & middleware wiring',
      issue: 'i_gateway',
      member: 'm_elena',
      hours: 3.5,
    },
    {
      summary: 'Integration tests for attribution tables',
      issue: 'i_gateway',
      member: 'm_marcus',
      hours: 2.0,
    },
    {
      summary: 'Reproduced token race in PGlite harness',
      issue: 'i_refresh',
      member: 'm_sam',
      hours: 1.5,
    },
    {
      summary: 'Kanban board layout and dark theme tokens',
      issue: 'i_kanban',
      member: 'm_elena',
      hours: 2.5,
    },
  ]),
  Teable.Seed.entity(Release, [
    { version: 'v2.4.0-rc1', project: 'p_v2', released: false },
    { version: 'v2.3.1', project: 'p_sync', released: true },
  ]),
  Teable.Seed.entity(Incident, [
    {
      title: 'Auth token refresh stall on EU edge',
      severity: 'Sev1',
      issue: 'i_refresh',
      resolved: false,
    },
    {
      title: 'Minor query cache warm-up delay',
      severity: 'Sev3',
      issue: 'i_schema',
      resolved: true,
    },
  ]),
]);

export const IssuesBoardPage = Teable.Page('IssuesBoard', {
  route: '/issues',
  auth: Teable.Auth.required(LinearAuth),
  queries: {
    backlog: backlogIssues,
    blocked: blockedIssues,
    projects: projectOverview,
  },
  actions: {
    transition: transitionIssueStatus,
    create: createIssue,
  },
  subscriptions: {
    sev1Alerts: { on: NotifySev1Incident, transport: 'sse', invalidates: [blockedIssues] },
  },
});

export const ActiveCyclePage = Teable.Page('ActiveCycle', {
  route: '/cycles/:teamKey',
  params: Schema.Struct({ teamKey: Schema.String }),
  auth: Teable.Auth.required(LinearAuth),
  queries: {
    cycleIssues: activeCycleIssues,
    workload: memberWorkload,
  },
  actions: {
    transition: transitionIssueStatus,
  },
  subscriptions: {
    incidentEscalated: {
      on: IncidentEscalated,
      transport: 'sse',
      invalidates: [activeCycleIssues],
    },
  },
});

const LinearModel = Teable.Model('LinearOS', {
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
    projectOverview,
    openIncidents,
    blockedIssues,
    memberWorkload,
    releaseReadiness,
    issueActivity,
  ],
  commands: [createIssue, transitionIssueStatus, logTime, declareIncident],
  events: [IssueStatusTransitioned, Sev1IncidentOpened, IncidentEscalated],
  workflows: [NotifySev1Incident],
  routines: [WeeklyCycleDigest],
  pages: [IssuesBoardPage, ActiveCyclePage],
  api: Teable.Api('LinearApi', {
    queries: [
      backlogIssues,
      issuesByStatus,
      issuesByPriority,
      activeCycleIssues,
      projectOverview,
      openIncidents,
      blockedIssues,
      memberWorkload,
      releaseReadiness,
      issueActivity,
    ],
    commands: [createIssue, transitionIssueStatus, logTime, declareIncident],
  }),
  auth: LinearAuth,
  seeds: linearSeeds,
});

export async function runStories(
  runner: ReturnType<typeof Teable.createMemoryStoryRunner>
): Promise<void> {
  runner.seed(Issue, [
    { id: 'iss_blocked', title: 'Blocked task', status: 'Blocked', priority: 'High', points: 5 },
    { id: 'iss_todo', title: 'Todo task', status: 'Todo', priority: 'Medium', points: 3 },
  ]);

  const forbidden = await runner.execute(
    transitionIssueStatus,
    { id: 'iss_todo', status: 'InProgress' },
    { userId: 'm_sam', roles: ['Member'] }
  );
  if (forbidden.ok || forbidden.errorTag !== 'Forbidden') {
    throw new Error(`Expected Forbidden for Member role, got ${JSON.stringify(forbidden)}`);
  }

  const blockedErr = await runner.execute(
    transitionIssueStatus,
    { id: 'iss_blocked', status: 'Done' },
    { userId: 'm_elena', roles: ['Lead'] }
  );
  if (blockedErr.ok || blockedErr.errorTag !== 'BlockedIssueCannotComplete') {
    throw new Error(`Expected BlockedIssueCannotComplete, got ${JSON.stringify(blockedErr)}`);
  }

  const okRes = await runner.execute(
    transitionIssueStatus,
    { id: 'iss_todo', status: 'InProgress' },
    { userId: 'm_elena', roles: ['Lead'] }
  );
  const todoAfter = runner.summary().getRecord(Issue, 'iss_todo');
  const blockedRec = runner.summary().getRecord(Issue, 'iss_blocked');
  if (
    !okRes.ok ||
    todoAfter?.status !== 'InProgress' ||
    todoAfter.priorityScore !== 3 ||
    blockedRec?.priorityScore !== 10
  ) {
    throw new Error(
      `Expected Todo -> InProgress with computed priorityScore, got ${JSON.stringify(okRes)}`
    );
  }
}

export default LinearModel;
