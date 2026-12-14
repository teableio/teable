import { PostgresDataQueryExecutor } from '@teable/v2-adapter-table-repository-postgres';
import {
  createV2NodeTestContainer,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  ActorId,
  CreateFieldCommand,
  DeleteFieldCommand,
  DeleteTableCommand,
  NoopLogger,
  RecordQueryPluginRunner,
  TableByIdSpec,
  TableId,
  v2CoreTokens,
  type ICommandBus,
  type IExecutionContext,
  startOperationAttribution,
} from '@teable/v2-core';
import { DataQueryDefinition, DataQueryService } from '@teable/v2-data-query';
import * as Schema from 'effect/Schema';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyDomainPlanToV2,
  compileDomainSync,
  emitDataQueryManifest,
  Entity,
  fn,
  label,
  lookup,
  Model,
  primary,
  provisionDomainToV2,
  Query,
  ref,
  renamedFrom,
  rollup,
  Seed,
  seedDomainToV2,
  type DomainBindings,
} from './index';

describe('@teable/v2-domain PGlite convergent Day-2 evolution matrix', () => {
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

  async function assertAllBoundTablesHealthy(bindings: DomainBindings): Promise<void> {
    for (const [entityName, binding] of Object.entries(bindings.entities)) {
      const tid = TableId.create(binding.tableId)._unsafeUnwrap();
      const res = await testContainer.tableRepository.findOne(context, TableByIdSpec.create(tid));
      expect(res.isOk(), `Expected live table for '${entityName}'`).toBe(true);
      const table = res._unsafeUnwrap();
      for (const f of table.getFields()) {
        expect(
          f.hasError().isError(),
          `Field '${entityName}.${f.name().toString()}' hasError=true`
        ).toBe(false);
      }
    }
  }

  it('1. removes full module (Company + Contact + cross-table links/lookups/rollups + symmetric link on Rep) with 0 ghosts & 0 errored fields', async () => {
    const baseId = testContainer.baseId.toString();
    const Rep = Entity('Rep', {
      name: Schema.NonEmptyString.pipe(primary, label('销售代表')),
    });
    const Company = Entity('Company', {
      name: Schema.NonEmptyString.pipe(primary, label('公司')),
      rep: ref(Rep, { relationship: 'manyOne' }),
    });
    const Contact = Entity('Contact', {
      name: Schema.NonEmptyString.pipe(primary, label('联系人')),
      company: ref(Company, { relationship: 'manyOne' }),
    });
    const DealV1 = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary, label('商机')),
      amount: Schema.Number.pipe(label('金额')),
      rep: ref(Rep, { relationship: 'manyOne' }),
      company: ref(Company, { relationship: 'manyOne' }),
      contact: ref(Contact, { relationship: 'manyOne' }),
    }).computed((_f, e) => ({
      companyName: lookup(e.via('company', Company).name).label('所属公司'),
      contactName: lookup(e.via('contact', Contact).name).label('主联系人'),
    }));
    const CompanyV1 = Company.computed((_f, e) => ({
      dealSum: rollup(e.from(DealV1, 'company').amount, 'sum').label('商机总额'),
    }));
    const RepV1 = Rep.computed((_f, e) => ({
      companyCount: rollup(e.from(CompanyV1, 'rep').name, 'countall').label('客户数'),
      dealTotal: rollup(e.from(DealV1, 'rep').amount, 'sum').label('个人业绩'),
    }));

    const ir1 = compileDomainSync(
      Model('ModuleDeletePGlite', { entities: [RepV1, CompanyV1, Contact, DealV1] })
    );
    const prov = await provisionDomainToV2({ ir: ir1, baseId, commandBus, context });
    await seedDomainToV2({
      ir: ir1,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(RepV1, [{ $id: 'r1', name: 'Alice' }]),
        Seed.entity(CompanyV1, [{ $id: 'c1', name: 'Acme', rep: 'r1' }]),
        Seed.entity(Contact, [{ $id: 'ct1', name: 'Bob', company: 'c1' }]),
        Seed.entity(DealV1, [
          { title: 'BigDeal', amount: 800, rep: 'r1', company: 'c1', contact: 'ct1' },
        ]),
      ]),
    });

    const DealV2 = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary, label('商机')),
      amount: Schema.Number.pipe(label('金额')),
      rep: ref(Rep, { relationship: 'manyOne' }),
    });
    const RepV2 = Rep.computed((_f, e) => ({
      dealTotal: rollup(e.from(DealV2, 'rep').amount, 'sum').label('个人业绩'),
    }));
    const qDeals = Query.all({ deals: DealV2 });
    const ir2 = compileDomainSync(
      Model('ModuleDeletePGlite', { entities: [RepV2, DealV2], queries: [qDeals.deals] })
    );

    const res = await applyDomainPlanToV2({
      ir: ir2,
      prevBindings: prov.bindings,
      baseId,
      commandBus,
      context,
      tableRepository: testContainer.tableRepository,
      allowBreaking: true,
    });

    expect(res.deletedFields).toBe(5);
    expect(res.deletedEntities).toBe(2);
    expect(Object.keys(res.bindings.entities).sort()).toEqual(['Deal', 'Rep']);
    await assertAllBoundTablesHealthy(res.bindings);

    const emitted = emitDataQueryManifest(ir2, res.bindings);
    const def = DataQueryDefinition.create(emitted.definitions.deals!)._unsafeUnwrap();
    const rows = (await queryService.execute(context, def))._unsafeUnwrap().rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: 'BigDeal', amount: 800 });
  }, 120_000);

  it('2. updates formula dropping legacyNote BEFORE deleting legacyNote -> 0 errored fields & live values recompute', async () => {
    const baseId = testContainer.baseId.toString();
    const ItemV1 = Entity('Item', {
      name: Schema.NonEmptyString.pipe(primary, label('名称')),
      price: Schema.Number.pipe(label('单价')),
      legacyNote: Schema.optional(Schema.String.pipe(label('旧备注'))),
    }).computed((f) => ({
      summary: fn.concat(f.name, ' - ', f.legacyNote).label('摘要'),
    }));
    const ir1 = compileDomainSync(Model('FormulaDropRef', { entities: [ItemV1] }));
    const prov = await provisionDomainToV2({ ir: ir1, baseId, commandBus, context });
    await seedDomainToV2({
      ir: ir1,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(ItemV1, [{ name: 'Widget', price: 42, legacyNote: 'old' }]),
      ]),
    });

    const ItemV2 = Entity('Item', {
      name: Schema.NonEmptyString.pipe(primary, label('名称')),
      price: Schema.Number.pipe(label('单价')),
    }).computed((f) => ({
      summary: fn.concat(f.name, ' #new').label('摘要'),
    }));
    const qItems = Query.all({ items: ItemV2 });
    const ir2 = compileDomainSync(
      Model('FormulaDropRef', { entities: [ItemV2], queries: [qItems.items] })
    );

    const res = await applyDomainPlanToV2({
      ir: ir2,
      prevBindings: prov.bindings,
      baseId,
      commandBus,
      context,
      tableRepository: testContainer.tableRepository,
      allowBreaking: true,
    });
    expect(res.deletedFields).toBe(1);
    await assertAllBoundTablesHealthy(res.bindings);
    await testContainer.processOutbox();

    const emitted = emitDataQueryManifest(ir2, res.bindings);
    const def = DataQueryDefinition.create(emitted.definitions.items!)._unsafeUnwrap();
    const rows = (await queryService.execute(context, def))._unsafeUnwrap().rows;
    expect(rows[0]).toMatchObject({ name: 'Widget', summary: 'Widget #new' });
  }, 120_000);

  it('3. executes safe renamedFrom entity & field renames keeping physical tableId/fieldId and rows', async () => {
    const baseId = testContainer.baseId.toString();
    const TicketV1 = Entity(
      'SupportTicket',
      {
        subject: Schema.NonEmptyString.pipe(primary, label('工单主题')),
        note: Schema.optional(Schema.String.pipe(label('说明'))),
      },
      { displayName: '支持工单' }
    );
    const ir1 = compileDomainSync(Model('RenameEvolution', { entities: [TicketV1] }));
    const prov = await provisionDomainToV2({ ir: ir1, baseId, commandBus, context });
    await seedDomainToV2({
      ir: ir1,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(TicketV1, [{ subject: 'Cannot login', note: 'Urgent case' }]),
      ]),
    });

    const oldTableId = prov.bindings.entities.SupportTicket!.tableId;
    const oldNoteFieldId = prov.bindings.entities.SupportTicket!.fields.note;

    const TicketV2Clean = Entity(
      'ServiceCase',
      {
        subject: Schema.NonEmptyString.pipe(primary, label('工单主题')),
        details: Schema.optional(Schema.String).pipe(renamedFrom('note'), label('详情备注')),
      },
      { renamedFrom: 'SupportTicket', displayName: '服务工单' }
    );
    const qCases = Query.all({ cases: TicketV2Clean });
    const ir2 = compileDomainSync(
      Model('RenameEvolution', { entities: [TicketV2Clean], queries: [qCases.cases] })
    );

    const res = await applyDomainPlanToV2({
      ir: ir2,
      prevBindings: prov.bindings,
      baseId,
      commandBus,
      context,
      tableRepository: testContainer.tableRepository,
    });
    expect(res.deletedFields).toBe(0);
    expect(res.deletedEntities).toBe(0);
    expect(Object.keys(res.bindings.entities)).toEqual(['ServiceCase']);
    expect(res.bindings.entities.ServiceCase!.tableId).toBe(oldTableId);
    expect(res.bindings.entities.ServiceCase!.fields.details).toBe(oldNoteFieldId);
    await assertAllBoundTablesHealthy(res.bindings);

    const table = (
      await testContainer.tableRepository.findOne(
        context,
        TableByIdSpec.create(TableId.create(oldTableId)._unsafeUnwrap())
      )
    )._unsafeUnwrap();
    expect(table.name().toString()).toBe('服务工单');
    expect(table.getFields().map((f) => f.name().toString())).toContain('详情备注');

    const emitted = emitDataQueryManifest(ir2, res.bindings);
    const def = DataQueryDefinition.create(emitted.definitions.cases!)._unsafeUnwrap();
    const rows = (await queryService.execute(context, def))._unsafeUnwrap().rows;
    expect(rows[0]).toMatchObject({ subject: 'Cannot login', details: 'Urgent case' });
  }, 120_000);

  it('4 & 5. updates Chinese displayName, rollup expression, select add/remove, and field type convert/replace cleanly', async () => {
    const baseId = testContainer.baseId.toString();
    const Team = Entity('Team', { name: Schema.NonEmptyString.pipe(primary, label('团队')) });
    const ProjectV1 = Entity('Project', {
      title: Schema.NonEmptyString.pipe(primary, label('项目名称')),
      priority: Schema.Literals(['Low', 'Med', 'High']).pipe(label('旧优先级')),
      scoreText: Schema.String.pipe(label('评分文本')),
      team: ref(Team, { relationship: 'manyOne' }),
    });
    const TeamV1 = Team.computed((_f, e) => ({
      projCount: rollup(e.from(ProjectV1, 'team').title, 'countall').label('项目指标'),
    }));
    const ir1 = compileDomainSync(Model('MutationsPGlite', { entities: [TeamV1, ProjectV1] }));
    const prov = await provisionDomainToV2({ ir: ir1, baseId, commandBus, context });
    await seedDomainToV2({
      ir: ir1,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(TeamV1, [{ $id: 't1', name: 'Core' }]),
        Seed.entity(ProjectV1, [{ title: 'Alpha', priority: 'Med', scoreText: '95', team: 't1' }]),
      ]),
    });

    // Safe displayName + select add only (allowed without allowBreaking)
    const ProjectSafe = Entity('Project', {
      title: Schema.NonEmptyString.pipe(primary, label('项目名称')),
      priority: Schema.Literals(['Low', 'Med', 'High', 'Urgent']).pipe(label('新优先级')),
      scoreText: Schema.String.pipe(label('评分文本')),
      team: ref(Team, { relationship: 'manyOne' }),
    });
    const TeamSafe = Team.computed((_f, e) => ({
      projCount: rollup(e.from(ProjectSafe, 'team').title, 'count').label('项目计数'),
    }));
    const irSafe = compileDomainSync(
      Model('MutationsPGlite', { entities: [TeamSafe, ProjectSafe] })
    );
    const safeRes = await applyDomainPlanToV2({
      ir: irSafe,
      prevBindings: prov.bindings,
      baseId,
      commandBus,
      context,
      tableRepository: testContainer.tableRepository,
    });
    expect(safeRes.bindings.entities.Project!.fieldMeta.priority?.displayName).toBe('新优先级');
    expect(safeRes.bindings.entities.Team!.fieldMeta.projCount?.rollupExpression).toBe(
      'count({values})'
    );
    await assertAllBoundTablesHealthy(safeRes.bindings);

    // Breaking: remove select option 'Med' + convert scoreText singleLineText -> number
    const ProjectBreaking = Entity('Project', {
      title: Schema.NonEmptyString.pipe(primary, label('项目名称')),
      priority: Schema.Literals(['Low', 'High', 'Urgent']).pipe(label('新优先级')),
      scoreText: Schema.Number.pipe(label('数字评分')),
      team: ref(Team, { relationship: 'manyOne' }),
    });
    const TeamBreaking = Team.computed((_f, e) => ({
      projCount: rollup(e.from(ProjectBreaking, 'team').title, 'count').label('项目计数'),
    }));
    const qProjects = Query.all({ projects: ProjectBreaking });
    const irBreaking = compileDomainSync(
      Model('MutationsPGlite', {
        entities: [TeamBreaking, ProjectBreaking],
        queries: [qProjects.projects],
      })
    );

    await expect(
      applyDomainPlanToV2({
        ir: irBreaking,
        prevBindings: safeRes.bindings,
        baseId,
        commandBus,
        context,
        tableRepository: testContainer.tableRepository,
        allowBreaking: false,
      })
    ).rejects.toThrow(/--allow-breaking/);

    const breakingRes = await applyDomainPlanToV2({
      ir: irBreaking,
      prevBindings: safeRes.bindings,
      baseId,
      commandBus,
      context,
      tableRepository: testContainer.tableRepository,
      allowBreaking: true,
    });
    expect(breakingRes.bindings.entities.Project!.fieldMeta.scoreText?.type).toBe('number');
    expect(breakingRes.bindings.entities.Project!.fieldMeta.priority?.choices).toEqual([
      'Low',
      'High',
      'Urgent',
    ]);
    await assertAllBoundTablesHealthy(breakingRes.bindings);

    const emitted = emitDataQueryManifest(irBreaking, breakingRes.bindings);
    const def = DataQueryDefinition.create(emitted.definitions.projects!)._unsafeUnwrap();
    const rows = (await queryService.execute(context, def))._unsafeUnwrap().rows;
    expect(rows[0]).toMatchObject({ title: 'Alpha', scoreText: 95 });
  }, 120_000);

  it('6 & 7. handles removalPolicy retain, syncWithLive external drift self-heal/prune, L3 preserve, and L3 conflict blocking', async () => {
    const baseId = testContainer.baseId.toString();
    const Keep = Entity('Keep', {
      name: Schema.NonEmptyString.pipe(primary, label('名称')),
      stage: Schema.Literals(['Draft', 'Live']).pipe(label('阶段')),
      amount: Schema.Number.pipe(label('金额')),
      oldCol: Schema.optional(Schema.String.pipe(label('将移除'))),
    });
    const Retained = Entity(
      'Retained',
      { title: Schema.NonEmptyString.pipe(primary, label('保留标题')) },
      { removalPolicy: 'retain' }
    );
    const Dropped = Entity('Dropped', {
      title: Schema.NonEmptyString.pipe(primary, label('删除标题')),
    });
    const ir1 = compileDomainSync(Model('DriftAndRetain', { entities: [Keep, Retained, Dropped] }));
    const prov = await provisionDomainToV2({ ir: ir1, baseId, commandBus, context });
    await seedDomainToV2({
      ir: ir1,
      bindings: prov.bindings,
      commandBus,
      context,
      processOutbox: () => testContainer.processOutbox(),
      seeds: Seed.dataset([
        Seed.entity(Keep, [{ name: 'Item1', stage: 'Draft', amount: 100, oldCol: 'x' }]),
        Seed.entity(Retained, [{ title: 'KeepMeInDb' }]),
      ]),
    });

    // External UI drift in PGlite:
    // - Delete Keep.amount + Keep.oldCol externally
    // - Delete Dropped table externally
    // - Add unmanaged UI column 'UiMemo' to Keep
    const keepTableId = prov.bindings.entities.Keep!.tableId;
    await commandBus.execute(
      context,
      DeleteFieldCommand.create({
        baseId,
        tableId: keepTableId,
        fieldId: prov.bindings.entities.Keep!.fields.amount!,
      })._unsafeUnwrap()
    );
    await commandBus.execute(
      context,
      DeleteFieldCommand.create({
        baseId,
        tableId: keepTableId,
        fieldId: prov.bindings.entities.Keep!.fields.oldCol!,
      })._unsafeUnwrap()
    );
    await commandBus.execute(
      context,
      DeleteTableCommand.create({
        baseId,
        tableId: prov.bindings.entities.Dropped!.tableId,
      })._unsafeUnwrap()
    );
    await commandBus.execute(
      context,
      CreateFieldCommand.create({
        baseId,
        tableId: keepTableId,
        field: { type: 'singleLineText', name: 'UiMemo' },
      })._unsafeUnwrap()
    );

    const KeepV2 = Entity('Keep', {
      name: Schema.NonEmptyString.pipe(primary, label('名称')),
      stage: Schema.Literals(['Draft', 'Live']).pipe(label('阶段')),
      amount: Schema.Number.pipe(label('金额')),
    });
    const qKeep = Query.all({ keeps: KeepV2 });
    const ir2 = compileDomainSync(
      Model('DriftAndRetain', { entities: [KeepV2], queries: [qKeep.keeps] })
    );

    // Notice NO allowBreaking needed because Retained is retained and Dropped/oldCol are pruned from live state!
    const syncRes = await applyDomainPlanToV2({
      ir: ir2,
      prevBindings: prov.bindings,
      baseId,
      commandBus,
      context,
      tableRepository: testContainer.tableRepository,
      syncWithLive: true,
    });

    expect(syncRes.retainedEntities).toBe(1);
    expect(syncRes.deletedEntities).toBe(0);
    expect(syncRes.deletedFields).toBe(0);
    expect(Object.keys(syncRes.bindings.entities)).toEqual(['Keep']);
    expect(syncRes.bindings.entities.Keep!.fields.oldCol).toBeUndefined();
    expect(syncRes.bindings.entities.Keep!.fields.amount).toBeDefined();
    expect(
      syncRes.plan.items.some(
        (i) => i.level === 'L3' && i.action === 'preserve' && i.fieldName === 'UiMemo'
      )
    ).toBe(true);
    await assertAllBoundTablesHealthy(syncRes.bindings);

    // Retained table still exists in PGlite, and UiMemo still exists on Keep
    const retainedId = TableId.create(prov.bindings.entities.Retained!.tableId)._unsafeUnwrap();
    expect(
      (
        await testContainer.tableRepository.findOne(context, TableByIdSpec.create(retainedId))
      ).isOk()
    ).toBe(true);
    const liveKeep = (
      await testContainer.tableRepository.findOne(
        context,
        TableByIdSpec.create(TableId.create(keepTableId)._unsafeUnwrap())
      )
    )._unsafeUnwrap();
    expect(liveKeep.getFields().map((f) => f.name().toString())).toEqual(
      expect.arrayContaining(['名称', '阶段', '金额', 'UiMemo'])
    );

    // Simulate L3 conflict: live select drift blocks even with allowBreaking: true
    await expect(
      applyDomainPlanToV2({
        ir: ir2,
        prevBindings: syncRes.bindings,
        baseId,
        commandBus,
        context,
        tableRepository: testContainer.tableRepository,
        allowBreaking: true,
        liveSnapshots: {
          [keepTableId]: {
            tableId: keepTableId,
            name: 'Keep',
            fields: [
              {
                fieldId: syncRes.bindings.entities.Keep!.fields.name!,
                name: '名称',
                type: 'singleLineText',
              },
              {
                fieldId: syncRes.bindings.entities.Keep!.fields.stage!,
                name: '阶段',
                type: 'singleSelect',
                choices: ['Draft', 'Live', 'UserAddedInUI'],
              },
              {
                fieldId: syncRes.bindings.entities.Keep!.fields.amount!,
                name: '金额',
                type: 'number',
              },
            ],
          },
        },
      })
    ).rejects.toThrow(/L3 conflicts/);
  }, 120_000);
});
