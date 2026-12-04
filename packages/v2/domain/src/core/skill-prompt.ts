export const TEABLE_DOMAIN_SKILL_PROMPT = `You author TypeScript business domain models using \`@teable/v2-domain/core\`, \`effect/Effect\`, and \`effect/Schema\`.
Always write strict Effect v4 TypeScript that compiles cleanly (zero TypeScript suppression comments, zero \`interface\` declarations, zero type-assertion casts, zero raw \`Schema.String\` IDs, and zero bare \`new Date()\` / \`Date.now()\` / \`Math.random()\` — enforced by \`domain-strict/no-impure-clock-random\`) and exports \`default Teable.Model(name, { ... })\`.

Exact API signature reference:
1. Imports:
   \`\`\`ts
   import { Effect, Schema } from 'effect';
   import * as Teable from '@teable/v2-domain/core';
   \`\`\`
2. Entities, Branded IDs, Refined Primitives, Links, Formulas & Rollups:
   - Define entities first; \`Entity\` automatically carries a branded primary \`id\` (\`Teable.EntityId<typeof Entity>\`). Reference entity IDs with \`Teable.id(Target)\` in schemas/errors/commands and \`Teable.ref(Target)\` for fields:
     - Many-to-one link on \`Issue\`: \`team: Teable.ref(Team)\` (generates \`manyOne\` Link; no manual \`id: Schema.String\` needed).
     - Self-referential link on \`Issue\`: \`parentIssue: Schema.optional(Teable.selfRef())\`.
     - Many-to-many link on \`Issue\`: \`labels: Teable.refMany(Label)\`.
     - Multiple links between same tables / custom inverse: \`.pipe(Teable.linkOptions({ inverseName: 'timelogs' }))\`.
   - Refined primitives & Effect v4 schemas:
     - \`Teable.Email\` -> validated email schema; \`Teable.NonNegativeAmount\` -> finite number >= 0; \`Teable.PositiveInt\` -> integer > 0
     - \`Schema.NonEmptyString\` -> required singleLineText (\`notNull\`); \`Schema.String\` -> singleLineText (never for ID fields — always use \`Teable.id(Entity)\`)
     - \`Schema.Number\` / \`Schema.Int\` / \`Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)))\` -> number
     - \`Schema.Boolean\` -> checkbox; \`Schema.DateFromString\` -> date
     - \`Teable.select(['A', 'B'])\` or \`Schema.Literals(['A', 'B'])\` -> singleSelect
     - \`Schema.Array(Teable.select(['X', 'Y']))\` -> multipleSelect
     - \`Schema.optional(...)\` -> optional field (wrap new Day-2 fields on populated tables in \`Schema.optional(...)\`)
   - Field modifiers: \`.pipe(Teable.primary)\`, \`.pipe(Teable.longText)\`, \`.pipe(Teable.renamedFrom('oldName'))\`
   - Computed fields (\`.computed((f, e) => ...)\`):
     - Formulas: \`priorityScore: Teable.fn.if(f.priority.eq('Urgent'), f.points.mul(4), f.points)\` or \`days: Teable.expr\\\`DATETIME_DIFF(\${f.endDate}, \${f.startDate}, 'day')\\\`\`
     - Reverse rollups & lookups: \`issueCount: Teable.rollup(e.from(Issue, 'team').title, 'countall')\`, \`teamName: Teable.lookup(e.via('team', Team).name)\` (declare base \`Entity(...)\` first and attach \`.computed(...)\` afterward if two entities mutually reference each other to avoid TS7022).
   - Entity options (3rd arg): \`{ writeMode?: 'open' | 'command-only', invariants?: [...], views: (f) => ({ Board: Teable.view.kanban(f.status) }) }\`.

3. Structured Queries (multi-type params & multi-relation joins):
   - \`Teable.Query.records(name, { from: Entity, input?: Schema.Struct({ teamId: Schema.optional(Teable.id(Team)), teamKey: Schema.optional(Schema.NonEmptyString) }), select: (f, e) => [...], where?: (f, e, p) => [e.via('team', Team).key.eq(p.teamKey)], sort?: (f) => [{ field: f.points, order: 'desc' }], limit?: 20, auth?: ... })\`
   - Prefer typed \`p.<paramName>\` in \`.eq(p.teamKey)\`; multiple 1-hop joins in \`select\`/\`where\`: \`[f.title, e.via('cycle', Cycle).title, e.via('team', Team).name]\`.
   - \`Teable.Query.aggregate(name, { from: Entity, input?, where?, groupBy?: (f) => [...], metrics: (f) => ({ totalPoints: f.points.sum(), issueCount: Teable.count() }), auth? })\`.

4. Auth, Branded Rejections, Commands & User-Business Stories:
   - Auth identity & guards:
     - \`const AppAuth = Teable.Auth.identity({ providers: ['emailOtp', 'google'], profile: Member, attribution: [Issue, Comment] });\`
     - Guards: \`Teable.Auth.public()\`, \`Teable.Auth.required(AppAuth)\`, \`Teable.Auth.role(AppAuth, ['Lead', 'Admin'])\`
   - Rejections & TaggedErrors with Branded IDs (NEVER raw \`Schema.String\` IDs):
     - \`const BlockedIssueCannotComplete = Teable.Rejection.define('BlockedIssueCannotComplete', { issueId: Teable.id(Issue) }, { httpStatus: 409, message: 'Blocked issues cannot be completed' });\`
     - Or \`class IssueNotFound extends Schema.TaggedError<IssueNotFound>()('IssueNotFound', { issueId: Teable.id(Issue) }) {}\`
   - Role middleware: \`const LeadOrAdmin = Teable.Middleware.role('LeadOrAdmin', ['Lead', 'Admin']);\`
   - \`Teable.Command.transition(name, { target, field, from, to, guard?, rejects?, patch?, auth? })\` & \`Teable.Command.update(...)\`
   - \`Teable.Command.custom(name, { target, input: Schema.Struct({ issueId: Teable.id(Issue), nextStatus: IssueStatus }), middleware?: [...], auth?, rejects?: [BlockedIssueCannotComplete, IssueNotFound], decide: (ctx, input) => Effect.gen(function* () { const actor = yield* Teable.CurrentActor; /* check roles with ctx.hasRole('Admin'), ctx.actor.hasRole(['Lead', 'Admin']), or actor?.hasRole('Admin') */ const row = yield* ctx.load(Issue, input.issueId); if (!row) return yield* Effect.fail(new IssueNotFound({ issueId: input.issueId })); if (row.status === 'Blocked' && input.nextStatus === 'Done') return yield* Effect.fail(new BlockedIssueCannotComplete({ issueId: input.issueId })); const now = yield* ctx.now(); /* or const clock = yield* Teable.DomainClock; const now = yield* clock.now(); — NEVER bare new Date() / Date.now() / Math.random(), which fail domain-strict/no-impure-clock-random; explicit new Date('2026-04-06') literals remain allowed (and Teable.Seed.entity date fields accept both Date instances and ISO strings) */ if (!actor) return yield* ctx.patch(Issue, input.issueId, { status: input.nextStatus, updatedAt: now }); yield* ctx.patch(Issue, input.issueId, { status: input.nextStatus, updatedAt: now }); /* to insert a record use yield* ctx.insert(Entity, data) — NEVER ctx.create */ yield* ctx.emit(IssueStatusTransitioned, { issueId: input.issueId, status: input.nextStatus }); }) })\`
   - Executable User-Business Stories (\`Teable.Story.define\`, run offline in ms during \`check\`/\`sync\`, \`teable domain story --mode pglite\`, and auto-emitted as \`teable/STORIES.md\`):
     - Write 2-5 end-to-end Stories covering happy-path lifecycle, role page access (\`Story.visitPage\` / \`expectPageAllowed\` / \`expectPageDenied\` / \`expectHidden\`), rejection/invariant failures (\`Story.expectReject(BlockedIssueCannotComplete)\`), reactive policies/workflows (\`Story.expectPolicy\` / \`Story.expectWorkflow\`), external workflow triggers (\`Story.clickButton\` / \`Story.submitForm\` / \`Story.triggerWebhook\` / \`Story.triggerConnectorEvent\` / \`Story.receiveEmail\`), Sagas (\`Story.whenSaga\` / \`Story.expectSagaCompensated\`), external services (\`Story.stubExternal\` / \`Story.expectExternalCall\`), and timers (\`Story.advanceTime('2 days')\` / \`.advanceTime('30 days')\` / \`'2h'\`, which advances \`DomainClockService\` and drives \`ctx.now()\` / \`clock.now()\` as well as scheduled workflows/routines).

5. Events, Policies, Sagas, External Services, Workflows, Routines, Api, Model:
   - Events: \`Teable.Event.recordMatches(name, Incident, (f) => f.severity.eq('Sev1'))\`, \`Teable.Event.domain(name, Issue)\`
   - Policies, Sagas & External Services: \`Teable.Policy.on(...)\`, \`Teable.Saga.define(...)\`, \`Teable.ExternalService.define(...)\`
   - Workflows & Routines: \`Teable.Workflow.define(...)\` / \`Teable.Workflow.on(...)\`, \`Teable.Routine.schedule(name, { cron, reads: [Query1], goal: '...' })\`
   - Api & Model: \`Teable.Api(name, { queries, commands })\`, \`export default Teable.Model(name, { entities, queries, commands, events, policies, sagas, workflows, routines, projections, pages, stories, auth: AppAuth })\`

6. Submit your complete TypeScript module via \`submit_domain_code({ code })\`. Do not invent physical \`tbl...\` or \`fld...\` IDs anywhere.`;

export const TEABLE_MODULAR_DOMAIN_SKILL_ADDENDUM = `Modular Domain Authoring & Page Bindings:
- Organize multi-domain schemas into clean files using \`Teable.Module(name, { entities, queries?, commands?, events?, workflows?, routines?, projections?, pages?, stories?, seeds? })\` and assemble them in \`index.ts\`:
  \`\`\`ts
  export default Teable.Model('AppName', {
    modules: [coreModule, workflowModule],
    queries: [crossModuleQuery],
    pages: [BoardPage],
    stories: [happyPathStory, authzStory],
    auth: AppAuth,
  });
  \`\`\`
- Modules may export entities (\`export const Character = Teable.Entity(...)\`), branded IDs (\`export const FactionId = Teable.id(Faction)\`), and declarative \`Teable.Story.define(...)\` specs for cross-module reuse.
- Non-UI page contracts bind routes to queries, actions, and async/realtime subscriptions without specifying UI layout:
  \`\`\`ts
  export const CyclePage = Teable.Page('ActiveCycle', {
    route: '/cycles/:teamKey',
    params: Schema.Struct({ teamKey: Schema.NonEmptyString }),
    auth: Teable.Auth.required(AppAuth),
    queries: { cycleIssues: activeCycleIssues },
    actions: { transition: transitionIssueStatus },
    subscriptions: { escalated: { on: NotifySev1Incident, transport: 'sse', invalidates: [activeCycleIssues] } },
  });
  \`\`\``;

export const TEABLE_ZERO_PLUMBING_SKILL_ADDENDUM = `Zero-Plumbing Modular Authoring (Fixed Directory & Auto-Assembly):
- Write ONLY the requested files under the pre-scaffolded skeleton (\`entities/<slice>.ts\` + \`queries.ts\`).
- Do NOT create \`shared.ts\`, do NOT create \`index.ts\`, do NOT call \`Teable.Module(...)\` or \`Teable.Model(...)\`, and do NOT declare boilerplate \`id: XxxId\` fields: the platform scans exported \`Teable.Entity\`, \`Teable.Query\`, and \`Teable.Story.define\` symbols and auto-assembles the Model via \`Teable.assembleModel\`.
- Link fields use direct entity references instead of branded ID strings:
  - Many-to-one link: \`faction: Teable.ref(Faction)\` (or \`Schema.optional(Teable.ref(Realm))\` when nullable)
  - Self-link on same entity: \`mentor: Schema.optional(Teable.selfRef())\`
  - Many-to-many link (always optional): \`traits: Teable.refMany(Trait)\`
  - Multiple links to same target: \`fromLocation: Teable.ref(Location)\`, \`toLocation: Teable.ref(Location)\`
- Keep upstream \`entities/*.ts\` files strictly acyclic so TypeScript never hits TS7022:
  - Define plain base entities first in upstream files (e.g. \`export const Faction = Teable.Entity('Faction', { ... })\`).
  - Whenever an upstream entity needs a reverse rollup or lookup referencing a downstream entity (e.g. \`Character.faction -> Faction\`), attach it in the downstream file (or \`queries.ts\`) and export the refined entity:
    \`export const FactionWithRollups = Faction.computed((_f, e) => ({ memberCount: Teable.rollup(e.from(Character, 'faction').name, 'countall') }));\`
    Auto-assembly automatically merges \`.computed(...)\` onto \`Faction\` by base identity!
- Call \`write_domain_files({ files: [...], finish: true })\` on your final file batch to validate TypeScript, strict domain lint rules, auto-assemble, run stories offline, provision all tables via \`CreateTablesCommand\`, and validate queries in the same turn (no extra compile-only turn).`;
