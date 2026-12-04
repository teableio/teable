import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import { describe, expect, it } from 'vitest';
import {
  applyDomainPlanToRemoteHttp,
  assembleModel,
  Auth,
  Command,
  compileDomainSync,
  count,
  createRemoteBase,
  createRemoteDomainBridge,
  CurrentActor,
  Email,
  Url,
  Phone,
  description,
  formatting,
  notNull,
  NonNegativeAmount,
  PositiveInt,
  DomainClockService,
  Entity,
  executeRemoteDataQuery,
  expr,
  ExternalService,
  fn,
  formula,
  getRemoteConcurrencyCap,
  label,
  lookup,
  makeMockClockService,
  Model,
  planDomainChanges,
  primary,
  provisionDomainToRemoteHttp,
  Query,
  ref,
  Rejection,
  renamedFrom,
  RoleNameSchema,
  rollup,
  Seed,
  seedDomainToRemoteHttp,
  selfRef,
  unique,
  UserIdSchema,
  view,
  type DomainBindings,
  type DomainSession,
} from './index';

type CapturedCall = {
  readonly method: string;
  readonly path: string;
  readonly body?: Record<string, unknown>;
};

type MockFieldDto = {
  readonly id: string;
  readonly name?: string;
  readonly type?: string;
  readonly options?: Record<string, unknown>;
  readonly [key: string]: unknown;
};

function isPlainRec(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getRec(obj: unknown, key: string): Record<string, unknown> | undefined {
  if (!isPlainRec(obj)) return undefined;
  const val = obj[key];
  return isPlainRec(val) ? val : undefined;
}

function getRecArray(obj: unknown, key: string): ReadonlyArray<Record<string, unknown>> {
  if (!isPlainRec(obj)) return [];
  const val = obj[key];
  return Array.isArray(val) ? val.filter(isPlainRec) : [];
}

function getStr(obj: unknown, key: string): string | undefined {
  if (!isPlainRec(obj)) return undefined;
  const val = obj[key];
  return typeof val === 'string' ? val : undefined;
}

function getBool(obj: unknown, key: string): boolean | undefined {
  if (!isPlainRec(obj)) return undefined;
  const val = obj[key];
  return typeof val === 'boolean' ? val : undefined;
}

function toMockFieldDtos(value: unknown): MockFieldDto[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): MockFieldDto[] => {
    if (!isPlainRec(item)) return [];
    const id = getStr(item, 'id') ?? '';
    return [
      {
        ...item,
        id,
        ...(getStr(item, 'name') !== undefined ? { name: getStr(item, 'name') } : {}),
        ...(getStr(item, 'type') !== undefined ? { type: getStr(item, 'type') } : {}),
        ...(getRec(item, 'options') ? { options: getRec(item, 'options') } : {}),
      },
    ];
  });
}

function createMockFetchHarness(opts?: {
  readonly createTablesStatus?: 201 | 404 | 501;
  readonly rejectInlineComputedWith?: 400 | 422;
}) {
  const createTablesStatus = opts?.createTablesStatus ?? 404;
  const rejectInlineComputedWith = opts?.rejectInlineComputedWith;
  const calls: CapturedCall[] = [];
  const tables = new Map<
    string,
    {
      id: string;
      baseId: string;
      name: string;
      fields: MockFieldDto[];
      views: Array<{
        id: string;
        name: string;
        type: string;
        options?: Record<string, unknown>;
      }>;
    }
  >();
  let seq = 1;

  const appendSymmetricLinks = (
    tableId: string,
    tableName: string,
    inputFields: MockFieldDto[]
  ) => {
    for (const f of inputFields) {
      if (f.type !== 'link') continue;
      const linkOpts = f.options;
      const foreignTableId = getStr(linkOpts, 'foreignTableId');
      const isOneWay = getBool(linkOpts, 'isOneWay');
      const symmetricFieldId = getStr(linkOpts, 'symmetricFieldId');
      if (!foreignTableId || isOneWay) continue;
      const foreign = tables.get(foreignTableId);
      if (!foreign) continue;
      foreign.fields.push({
        id: symmetricFieldId ?? `fldsym${seq++}`,
        name: tableName,
        type: 'link',
        options: {
          relationship: foreignTableId === tableId ? 'manyOne' : 'oneMany',
          foreignTableId: tableId,
          symmetricFieldId: f.id,
        },
      });
    }
  };

  const mockFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = `${url.pathname}${url.search}`;
    const rawBody: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    const body = isPlainRec(rawBody) ? rawBody : undefined;
    calls.push({ method, path, body });

    if (method === 'POST' && url.pathname === '/api/base') {
      return new Response(
        JSON.stringify({ id: 'bseRemoteTest000001', name: body?.name, spaceId: body?.spaceId }),
        { status: 201 }
      );
    }

    if (method === 'POST' && url.pathname === '/api/v2/tables/createTables') {
      if (createTablesStatus !== 201) {
        return new Response(JSON.stringify({ message: 'Not implemented' }), {
          status: createTablesStatus,
        });
      }
      const baseId = String(body!.baseId);
      const rawTables = getRecArray(body, 'tables');
      if (
        rejectInlineComputedWith !== undefined &&
        rawTables.some((t) =>
          toMockFieldDtos(t.fields).some((f) => f.type === 'lookup' || f.type === 'rollup')
        )
      ) {
        return new Response(
          JSON.stringify({ message: 'Legacy server does not allow inlined computed fields' }),
          { status: rejectInlineComputedWith }
        );
      }
      const created = rawTables.map((t) => {
        const tableId = String(t.tableId);
        const inputFields = toMockFieldDtos(t.fields);
        const rawViews = getRecArray(t, 'views');
        const views = (rawViews.length > 0 ? rawViews : [{ name: 'Grid', type: 'grid' }]).map(
          (v, idx) => ({
            id: `viw${tableId.slice(3, 12)}${idx}`,
            name: String(v.name ?? 'Grid'),
            type: String(v.type ?? 'grid'),
          })
        );
        const tableObj = {
          id: tableId,
          baseId,
          name: String(t.name),
          fields: [...inputFields],
          views,
        };
        tables.set(tableId, tableObj);
        return { tableObj, inputFields };
      });
      for (const { tableObj, inputFields } of created) {
        appendSymmetricLinks(tableObj.id, tableObj.name, inputFields);
      }
      return new Response(
        JSON.stringify({ ok: true, data: { tables: created.map((c) => c.tableObj) } }),
        { status: 201 }
      );
    }

    if (method === 'POST' && url.pathname === '/api/v2/tables/create') {
      const tableId = String(body!.tableId);
      const inputFields = toMockFieldDtos(body?.fields);
      const rawViews = getRecArray(body, 'views');
      const views = (rawViews.length > 0 ? rawViews : [{ name: 'Grid', type: 'grid' }]).map(
        (v, idx) => ({
          id: `viw${tableId.slice(3, 12)}${idx}`,
          name: String(v.name ?? 'Grid'),
          type: String(v.type ?? 'grid'),
        })
      );
      const tableObj = {
        id: tableId,
        baseId: String(body!.baseId),
        name: String(body!.name),
        fields: [...inputFields],
        views,
      };
      tables.set(tableId, tableObj);
      appendSymmetricLinks(tableId, tableObj.name, inputFields);
      return new Response(JSON.stringify({ ok: true, data: { table: tableObj } }), { status: 201 });
    }

    if (method === 'GET' && url.pathname === '/api/v2/tables/get') {
      const tableId = url.searchParams.get('tableId')!;
      const t = tables.get(tableId);
      if (!t) return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
      return new Response(JSON.stringify({ ok: true, data: { table: t } }), { status: 200 });
    }

    const fieldCreateMatch = url.pathname.match(/^\/api\/table\/([^/]+)\/field$/);
    if (method === 'POST' && fieldCreateMatch) {
      const tableId = fieldCreateMatch[1]!;
      const host = tables.get(tableId)!;
      const newField: MockFieldDto = { ...body!, id: String(body!.id ?? `fldauto${seq++}`) };

      if (newField.type === 'rollup' || newField.isLookup === true) {
        const lookupOpts = getRec(newField, 'lookupOptions');
        const foreignTableId = getStr(lookupOpts, 'foreignTableId');
        const linkFieldId = getStr(lookupOpts, 'linkFieldId');
        const lookupFieldId = getStr(lookupOpts, 'lookupFieldId');
        const foreign = foreignTableId ? tables.get(foreignTableId) : undefined;
        const hasLink = linkFieldId ? host.fields.some((f) => f.id === linkFieldId) : false;
        const hasTarget = lookupFieldId
          ? Boolean(foreign?.fields.some((f) => f.id === lookupFieldId))
          : false;
        if (!hasLink || !hasTarget) {
          return new Response(
            JSON.stringify({
              message: 'RollupField lookup field not found',
              status: 400,
              code: 'validation_error',
            }),
            { status: 400 }
          );
        }
      }

      if (newField.type === 'formula') {
        const expression = String(getStr(newField.options, 'expression') ?? '');
        const refs = Array.from(expression.matchAll(/\{(fld[^}]+)\}/g), (m) => m[1]!);
        const missing = refs.find((fid) => !host.fields.some((f) => f.id === fid));
        if (missing) {
          return new Response(
            JSON.stringify({
              message: `Formula referenced field '${missing}' not found`,
              status: 400,
              code: 'validation_error',
            }),
            { status: 400 }
          );
        }
      }

      host.fields.push(newField);

      if (newField.type === 'link') {
        const linkOpts = newField.options;
        const foreignTableId = getStr(linkOpts, 'foreignTableId');
        const isOneWay = getBool(linkOpts, 'isOneWay');
        if (foreignTableId && !isOneWay) {
          const foreign = tables.get(foreignTableId);
          if (foreign) {
            foreign.fields.push({
              id: `fldsym${seq++}`,
              name: host.name,
              type: 'link',
              options: {
                relationship: foreignTableId === tableId ? 'manyOne' : 'oneMany',
                foreignTableId: tableId,
                symmetricFieldId: newField.id,
              },
            });
          }
        }
      }

      return new Response(JSON.stringify(newField), { status: 201 });
    }

    const viewOptionsMatch = url.pathname.match(/^\/api\/table\/([^/]+)\/view\/([^/]+)\/options$/);
    if (method === 'PATCH' && viewOptionsMatch) {
      const tbl = tables.get(viewOptionsMatch[1]!);
      const v = tbl?.views.find((cand) => cand.id === viewOptionsMatch[2]!);
      if (!tbl || !v) {
        return new Response(JSON.stringify({ message: 'View not found' }), { status: 404 });
      }
      v.options = {
        ...v.options,
        ...getRec(body, 'options'),
      };
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    const baseTablesListMatch = url.pathname.match(/^\/api\/base\/([^/]+)\/table$/);
    if (method === 'GET' && baseTablesListMatch) {
      const targetBaseId = baseTablesListMatch[1]!;
      const rows = Array.from(tables.values())
        .filter((t) => t.baseId === targetBaseId)
        .map((t) => ({ id: t.id, name: t.name }));
      return new Response(JSON.stringify(rows), { status: 200 });
    }

    const tableRenameMatch = url.pathname.match(/^\/api\/base\/([^/]+)\/table\/([^/]+)\/name$/);
    if (method === 'PUT' && tableRenameMatch) {
      const tbl = tables.get(tableRenameMatch[2]!);
      if (!tbl)
        return new Response(JSON.stringify({ message: 'Table not found' }), { status: 404 });
      tbl.name = String(body?.name ?? tbl.name);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    const fieldPatchMatch = url.pathname.match(/^\/api\/table\/([^/]+)\/field\/([^/]+)$/);
    if (method === 'PATCH' && fieldPatchMatch) {
      const host = tables.get(fieldPatchMatch[1]!);
      const fldIdx = host?.fields.findIndex((f) => f.id === fieldPatchMatch[2]!) ?? -1;
      if (!host || fldIdx < 0) {
        return new Response(JSON.stringify({ message: 'Field not found' }), { status: 404 });
      }
      const prev = host.fields[fldIdx]!;
      const updated = {
        ...prev,
        ...(body?.name !== undefined ? { name: String(body.name) } : {}),
      };
      host.fields[fldIdx] = updated;
      return new Response(JSON.stringify(updated), { status: 200 });
    }

    const fieldConvertMatch = url.pathname.match(
      /^\/api\/table\/([^/]+)\/field\/([^/]+)\/convert$/
    );
    if (method === 'PUT' && fieldConvertMatch) {
      const host = tables.get(fieldConvertMatch[1]!);
      const fldIdx = host?.fields.findIndex((f) => f.id === fieldConvertMatch[2]!) ?? -1;
      if (host && fldIdx >= 0) {
        host.fields[fldIdx] = {
          ...host.fields[fldIdx]!,
          ...body,
          id: fieldConvertMatch[2]!,
        };
      }
      return new Response(JSON.stringify({ id: fieldConvertMatch[2], ...body }), { status: 200 });
    }

    const fieldDeleteMatch = url.pathname.match(/^\/api\/table\/([^/]+)\/field\/([^/]+)$/);
    if (method === 'DELETE' && fieldDeleteMatch) {
      const tableId = fieldDeleteMatch[1]!;
      const fieldId = fieldDeleteMatch[2]!;
      const host = tables.get(tableId);
      const target = host?.fields.find((f) => f.id === fieldId);
      if (!host || !target) {
        return new Response(JSON.stringify({ message: 'Field not found' }), { status: 404 });
      }
      host.fields = host.fields.filter((f) => f.id !== fieldId);
      const foreignTableId = getStr(target.options, 'foreignTableId');
      const symmetricFieldId = getStr(target.options, 'symmetricFieldId');
      if (target.type === 'link' && foreignTableId && symmetricFieldId) {
        const foreign = tables.get(foreignTableId);
        if (foreign) {
          foreign.fields = foreign.fields.filter((f) => f.id !== symmetricFieldId);
        }
      }
      return new Response(null, { status: 204 });
    }

    const tableDeleteMatch = url.pathname.match(/^\/api\/base\/([^/]+)\/table\/([^/]+)$/);
    if (method === 'DELETE' && tableDeleteMatch) {
      const tableId = tableDeleteMatch[2]!;
      if (!tables.has(tableId)) {
        return new Response(JSON.stringify({ message: 'Table not found' }), { status: 404 });
      }
      tables.delete(tableId);
      return new Response(JSON.stringify({ deleted: true }), { status: 200 });
    }

    const viewCreateMatch = url.pathname.match(/^\/api\/table\/([^/]+)\/view$/);
    if (method === 'POST' && viewCreateMatch) {
      return new Response(
        JSON.stringify({ id: `viwnew${seq++}`, name: body!.name, type: body!.type }),
        { status: 201 }
      );
    }

    const recordsBatchMatch = url.pathname.match(/^\/api\/table\/([^/]+)\/record$/);
    if (method === 'POST' && recordsBatchMatch) {
      const rows = getRecArray(body, 'records');
      const created = rows.map((r) => ({
        id: `rec${String(seq++).padStart(14, '0')}`,
        fields: getRec(r, 'fields') ?? {},
      }));
      return new Response(JSON.stringify({ records: created }), { status: 201 });
    }
    if (method === 'PATCH' && recordsBatchMatch) {
      const rows = getRecArray(body, 'records');
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (method === 'GET' && recordsBatchMatch) {
      return new Response(JSON.stringify({ records: [{ id: 'rec00000000000001', fields: {} }] }), {
        status: 200,
      });
    }

    const singleRecordMatch = url.pathname.match(/^\/api\/table\/([^/]+)\/record\/([^/]+)$/);
    if (singleRecordMatch) {
      const tableObj = tables.get(singleRecordMatch[1]!)!;
      const primaryId = String(tableObj.fields[0]?.id ?? '');
      const statusField = tableObj.fields.find((f) => f.name === 'stage' || f.name === '阶段');
      if (method === 'GET') {
        return new Response(
          JSON.stringify({
            id: singleRecordMatch[2],
            fields: {
              ...(primaryId ? { [primaryId]: 'Acme Renewal' } : {}),
              ...(statusField ? { [String(statusField.id)]: 'Qualified' } : {}),
            },
          }),
          { status: 200 }
        );
      }
      if (method === 'PATCH') {
        return new Response(JSON.stringify({ id: singleRecordMatch[2], fields: {} }), {
          status: 200,
        });
      }
      if (method === 'DELETE') {
        return new Response(JSON.stringify({ id: singleRecordMatch[2], deleted: true }), {
          status: 200,
        });
      }
    }

    if (method === 'POST' && url.pathname === '/api/v2/queries/execute') {
      const def = getRec(body, 'definition');
      const defKind = getStr(def, 'kind');
      const selectItems = getRecArray(def, 'select');
      if (defKind === 'records' && selectItems.some((s) => getStr(s, 'alias') === 'company')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              rows: [
                {
                  id: 'rec00000000000003',
                  title: 'Acme Renewal',
                  company: { id: 'rec00000000000002', title: 'Child Inc' },
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          data: { rows: [{ id: 'g1', stage: 'Qualified', total: 50000 }] },
        }),
        { status: 200 }
      );
    }

    return new Response(JSON.stringify({ message: `Unhandled ${method} ${path}` }), {
      status: 404,
    });
  };

  return { calls, tables, mockFetch };
}

describe('@teable/v2-domain Remote HTTP Provisioner & Bridge', () => {
  it('sends display options and constraints in one batch create', async () => {
    const Company = Entity('Company', {
      name: Schema.String.pipe(primary),
      email: Email.pipe(notNull, unique, description('Contact')),
      site: Url,
      phone: Phone,
      amount: NonNegativeAmount.pipe(formatting({ type: 'currency', precision: 1, symbol: '€' })),
      qty: PositiveInt,
    });
    const ir = compileDomainSync(assembleModel('CRM', [{ Company }]));
    const { mockFetch, calls } = createMockFetchHarness({ createTablesStatus: 201 });
    await provisionDomainToRemoteHttp({
      endpoint: 'https://test.local',
      token: 'test',
      baseId: 'bseRemoteTest000001',
      ir,
      fetch: mockFetch,
    });
    const [table] = getRecArray(
      calls.find((c) => c.path.endsWith('/createTables'))?.body,
      'tables'
    );
    expect(getRecArray(table, 'fields')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'email',
          description: 'Contact',
          notNull: true,
          unique: true,
          options: { showAs: { type: 'email' } },
        }),
        expect.objectContaining({ name: 'site', options: { showAs: { type: 'url' } } }),
        expect.objectContaining({ name: 'phone', options: { showAs: { type: 'phone' } } }),
        expect.objectContaining({
          name: 'amount',
          options: { formatting: { type: 'currency', symbol: '€', precision: 1 } },
        }),
        expect.objectContaining({
          name: 'qty',
          options: { formatting: { type: 'decimal', precision: 0 } },
        }),
      ])
    );
    expect(calls.some((c) => c.path.includes('/field'))).toBe(false);
  });

  it('provisions tables via Phase A /api/v2/tables/create and Phase B links/rollups/lookups/formulas, batches seeds, and executes remote queries & commands', async () => {
    const CompanyBase = Entity('Company', {
      name: Schema.NonEmptyString.pipe(primary),
      parentCompany: Schema.optional(selfRef({ relationship: 'manyOne' })),
      tier: Schema.Literals(['Enterprise', 'MidMarket', 'SMB']),
    });

    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        company: ref(CompanyBase),
        amount: Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
        stage: Schema.Literals(['Qualified', 'ClosedWon']),
      },
      { views: (f) => ({ Board: view.kanban(f.stage) }) }
    ).computed((f, e) => ({
      companyTier: lookup(e.via('company', CompanyBase).tier),
      weightedValue: fn.if(f.stage.eq('ClosedWon'), f.amount, f.amount.mul(0.5)),
    }));

    const CompanyStep1 = CompanyBase.computed((_f, e) => ({
      totalPipeline: rollup(e.from(Deal, 'company').amount, 'sum'),
      dealCount: rollup(e.from(Deal, 'company').title, 'countall'),
    }));

    const Company = CompanyStep1.computed((f) => ({
      isBigAccount: fn.if(f.totalPipeline.gte(10000), 'Big', 'Standard'),
    }));

    const PipelineSummary = Query.aggregate('pipelineSummary', {
      from: Deal,
      input: Schema.Struct({ minAmount: Schema.optional(Schema.Number) }),
      where: (f, _e, p) => [f.amount.gte(p.minAmount)],
      groupBy: (f) => [f.stage],
      metrics: (f) => ({ total: f.amount.sum(), deals: count() }),
    });

    const DealIdSchema = Schema.String.pipe(Schema.brand('DealId'));
    const WinDeal = Command.update('winDeal', {
      target: Deal,
      input: Schema.Struct({ id: DealIdSchema }),
      guard: (f) => [f.stage.eq('Qualified')],
      patch: { stage: 'ClosedWon' },
    });

    const CreateDeal = Command.create('createDeal', {
      target: Deal,
      input: Schema.Struct({ title: Schema.String, company: Schema.String, amount: Schema.Number }),
    });

    const model = assembleModel('HubSpotMini', [
      { Company, Deal, PipelineSummary, WinDeal, CreateDeal },
    ]);
    const ir = compileDomainSync(model);

    const { calls, mockFetch } = createMockFetchHarness();
    const base = await createRemoteBase({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      spaceId: 'spc123',
      name: 'HubSpot Mini',
      fetch: mockFetch,
    });
    expect(base.id).toBe('bseRemoteTest000001');

    const prov = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: base.id,
      ir,
      fetch: mockFetch,
    });

    expect(prov.stats.tablesCreated).toBe(2);
    expect(prov.stats.phaseBLinksCreated).toBe(1); // Company.parentCompany self-ref deferred to Phase B1
    expect(prov.stats.phaseBComputedCreated).toBe(4); // totalPipeline, dealCount, companyTier, isBigAccount

    const createTableCalls = calls.filter((c) => c.path === '/api/v2/tables/create');
    expect(createTableCalls).toHaveLength(2);
    for (const c of createTableCalls) {
      expect(c.body?.records).toEqual([]);
    }

    const createFieldCalls = calls.filter(
      (c) => c.path.includes('/api/table/') && c.method === 'POST' && c.path.endsWith('/field')
    );
    const lookupCall = createFieldCalls.find((c) => c.body?.isLookup === true);
    expect(lookupCall?.body).toMatchObject({
      name: 'companyTier',
      type: 'singleSelect',
      isLookup: true,
      lookupOptions: {
        foreignTableId: prov.bindings.entities.Company!.tableId,
        linkFieldId: prov.bindings.entities.Deal!.fields.company,
        lookupFieldId: prov.bindings.entities.Company!.fields.tier,
      },
    });

    const rollupCall = createFieldCalls.find(
      (c) => c.body?.type === 'rollup' && c.body?.name === 'totalPipeline'
    );
    expect(rollupCall?.body).toMatchObject({
      type: 'rollup',
      options: { expression: 'sum({values})' },
      lookupOptions: {
        foreignTableId: prov.bindings.entities.Deal!.tableId,
        lookupFieldId: prov.bindings.entities.Deal!.fields.amount,
      },
    });

    const viewOptionsCall = calls.find(
      (c) =>
        c.method === 'PATCH' &&
        c.path ===
          `/api/table/${prov.bindings.entities.Deal!.tableId}/view/${prov.bindings.entities.Deal!.views.Board}/options`
    );
    expect(viewOptionsCall?.body).toEqual({
      options: { stackFieldId: prov.bindings.entities.Deal!.fields.stage },
    });

    const seedRes = await seedDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: base.id,
      ir,
      bindings: prov.bindings,
      seeds: {
        Company: [
          { $id: 'parent', name: 'Parent Corp', tier: 'Enterprise' },
          { $id: 'child', name: 'Child Inc', parentCompany: '$Company:parent', tier: 'MidMarket' },
        ],
        Deal: [
          {
            $id: 'd1',
            title: 'Acme Renewal',
            company: '$Company:child',
            amount: 50000,
            stage: 'Qualified',
          },
        ],
      },
      fetch: mockFetch,
    });
    expect(seedRes.totalCreated).toBe(3);
    expect(seedRes.totalUpdated).toBe(1);
    expect(seedRes.totalSkipped).toBe(0);
    // 2 idempotency GETs (Company + Deal) + 2 batch POSTs + 1 deferred self-link PATCH
    expect(seedRes.httpRequests).toBe(5);

    const rows = await executeRemoteDataQuery({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      definition: {
        version: 1,
        tableId: prov.bindings.entities.Deal!.tableId,
        kind: 'aggregate',
        aggregates: [
          {
            fieldId: prov.bindings.entities.Deal!.fields.amount!,
            statisticFunc: 'sum',
            alias: 'total',
          },
        ],
      },
      fetch: mockFetch,
    });
    expect(rows).toHaveLength(1);

    const bridge = createRemoteDomainBridge({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: base.id,
      ir,
      model,
      bindings: prov.bindings,
      fetch: mockFetch,
    });
    const qRows = await bridge.executeQuery('pipelineSummary', { minAmount: 1000 });
    expect(qRows).toHaveLength(1);

    const createdDeal = await bridge.executeCommand(
      'createDeal',
      { title: 'New Deal', company: 'rec00000000000002', amount: 12000 },
      null
    );
    expect(getStr(createdDeal, 'id')).toMatch(/^rec/);

    const wonDeal = await bridge.executeCommand('winDeal', { id: 'rec00000000000003' }, null);
    expect(getStr(wonDeal, 'stage')).toBe('ClosedWon');

    // Day-2 schema evolution over HTTP
    const CompanyV2Base = Entity('Company', {
      name: Schema.NonEmptyString.pipe(primary),
      parentCompany: Schema.optional(selfRef({ relationship: 'manyOne' })),
      tier: Schema.Literals(['Enterprise', 'MidMarket', 'SMB', 'Strategic']),
      industry: Schema.optional(Schema.String),
    });
    const DealV2 = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        company: ref(CompanyV2Base),
        amount: Schema.Number.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
        stage: Schema.Literals(['Qualified', 'ClosedWon']),
      },
      { views: { Board: view.kanban('stage'), PriorityGrid: view.grid() } }
    ).computed((f, e) => ({
      companyTier: lookup(e.via('company', CompanyV2Base).tier),
      weightedValue: fn.if(f.stage.eq('ClosedWon'), f.amount, f.amount.mul(0.5)),
    }));
    const CompanyV2 = CompanyV2Base.computed((_f, e) => ({
      totalPipeline: rollup(e.from(DealV2, 'company').amount, 'sum'),
      dealCount: rollup(e.from(DealV2, 'company').title, 'countall'),
    })).computed((f) => ({
      isBigAccount: fn.if(f.totalPipeline.gte(10000), 'Big', 'Standard'),
    }));
    const modelV2 = Model('HubSpotMini', { entities: [CompanyV2, DealV2] });
    const irV2 = compileDomainSync(modelV2);
    const evolved = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: base.id,
      ir: irV2,
      prevBindings: prov.bindings,
      fetch: mockFetch,
    });
    expect(evolved.stats.appliedItems).toBe(3); // update tier choices, create industry, create PriorityGrid view
    expect(calls.some((c) => c.method === 'PUT' && c.path.includes('/convert'))).toBe(true);
    expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/view'))).toBe(true);
  });

  it('resolves inverse rollup and via lookup definitions cleanly', () => {
    const Account = Entity('Account', { name: Schema.NonEmptyString.pipe(primary) });
    const Contact = Entity('Contact', {
      email: Schema.NonEmptyString.pipe(primary),
      account: Schema.optional(ref(Account)),
    }).computed((_f, e) => ({
      accountName: lookup(e.via('account', Account).name),
    }));
    const AccountWithCounts = Account.computed((_f, e) => ({
      contactCount: rollup(e.from(Contact, 'account').email, 'countall'),
    }));
    expect(
      compileDomainSync(Model('M', { entities: [AccountWithCounts, Contact] })).entities
    ).toHaveLength(2);
  });

  it('orders multi-layer interleaved Formula/Rollup fields, supports partial-failure resume, sets Kanban stackFieldId, and unwraps query links', async () => {
    const Region = Entity('Region', {
      name: Schema.NonEmptyString.pipe(primary),
      parent: Schema.optional(selfRef({ relationship: 'manyOne' })),
      quota: Schema.Number,
    });
    const Rep = Entity('Rep', {
      name: Schema.NonEmptyString.pipe(primary),
      region: ref(Region),
    });
    const Deal = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        owner: ref(Rep),
        status: Schema.Literals(['Open', 'Won']),
      },
      { views: { Board: view.kanban('status') } }
    );
    const Line = Entity('Line', {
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

    const dealsQuery = Query.records('dealsList', {
      from: DealMetrics,
      select: (f) => [f.title, f.owner],
    });

    const model = assembleModel('FourLayerCRM', [
      { Region, Rep, Deal, Line },
      { DealTotals, DealMetrics, RepTotals, RegionTotals, RegionGroup, RegionMetrics, dealsQuery },
    ]);
    const ir = compileDomainSync(model);

    // Part A: Initial provision of 4-layer interleaved graph passes strict mock validation
    const harness1 = createMockFetchHarness();
    const prov = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseFourLayer0001',
      ir,
      fetch: harness1.mockFetch,
    });
    expect(prov.stats.phaseBComputedCreated).toBe(6);

    const dealBoardView = harness1.tables
      .get(prov.bindings.entities.Deal!.tableId)!
      .views.find((v) => v.name === 'Board');
    expect(dealBoardView?.options).toEqual({
      stackFieldId: prov.bindings.entities.Deal!.fields.status,
    });

    // Verify query link unwrapping + auto id projection
    const bridge = createRemoteDomainBridge({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseFourLayer0001',
      ir,
      model,
      bindings: prov.bindings,
      fetch: async (input, init) => {
        if (String(input).endsWith('/api/v2/queries/execute')) {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                rows: [
                  {
                    id: 'rec00000000000099',
                    title: 'Enterprise Deal',
                    owner: { id: 'recRep00000000001', title: 'Alice' },
                  },
                ],
              },
            }),
            { status: 200 }
          );
        }
        return harness1.mockFetch(input, init);
      },
    });
    const bridgeRows = await bridge.executeQuery<{ id: string; title: string; owner: string }>(
      'dealsList'
    );
    expect(bridgeRows).toEqual([
      { id: 'rec00000000000099', title: 'Enterprise Deal', owner: 'recRep00000000001' },
    ]);

    // Part B: Simulate failure midway through Phase B, verify onPartialBindings, and resume via evolve with 0 duplicate tables
    const harness2 = createMockFetchHarness();
    const savedPartials: DomainBindings[] = [];
    let fieldCreates = 0;
    const flakyFetch: typeof fetch = async (input, init) => {
      if ((init?.method ?? 'GET') === 'POST' && String(input).includes('/field')) {
        fieldCreates += 1;
        // Fail on the 4th field creation (after selfRef link + 2 computed fields)
        if (fieldCreates === 4) {
          return new Response(JSON.stringify({ message: 'Simulated transient error' }), {
            status: 500,
          });
        }
      }
      return harness2.mockFetch(input, init);
    };

    await expect(
      provisionDomainToRemoteHttp({
        endpoint: 'https://staging.example.test',
        token: 'tok-test',
        baseId: 'bseFourLayer0002',
        ir,
        fetch: flakyFetch,
        onPartialBindings: (partial) => {
          savedPartials.push(partial);
        },
      })
    ).rejects.toMatchObject({
      status: 500,
      httpStatus: 500,
      _tag: 'InternalError',
      retryable: true,
      message: 'Simulated transient error',
    });

    expect(savedPartials.length).toBeGreaterThanOrEqual(2);
    const latestPartial = savedPartials[savedPartials.length - 1]!;
    expect(Object.keys(latestPartial.entities)).toHaveLength(4);
    expect(latestPartial.entities.Region!.fields.childWon).toBeUndefined();
    expect(latestPartial.entities.Region!.fields.totalWon).toBeUndefined();

    const tablesCreatedBeforeResume = harness2.calls.filter(
      (c) => c.path === '/api/v2/tables/create'
    ).length;
    expect(tablesCreatedBeforeResume).toBe(4);

    // Resume via evolve plan using latestPartial
    const resumed = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseFourLayer0002',
      ir,
      prevBindings: latestPartial,
      fetch: harness2.mockFetch,
    });
    expect(resumed.stats.appliedItems).toBe(4);
    const tablesCreatedAfterResume = harness2.calls.filter(
      (c) => c.path === '/api/v2/tables/create'
    ).length;
    expect(tablesCreatedAfterResume).toBe(4); // 0 duplicate tables
    expect(resumed.bindings.entities.Region!.fields.totalWon).toBeTruthy();

    // Part C: Day-2 evolve adding a multi-layer chain onto an existing model
    const CompanyEvolveBase = Entity('ECompany', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const DealEvolveBase = Entity('EDeal', {
      title: Schema.NonEmptyString.pipe(primary),
      company: ref(CompanyEvolveBase),
      amount: Schema.Number,
      won: Schema.Boolean,
    });
    const irEvolve1 = compileDomainSync(
      Model('EvolveChain', { entities: [CompanyEvolveBase, DealEvolveBase] })
    );
    const harness3 = createMockFetchHarness();
    const provE1 = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseEvolve0001',
      ir: irEvolve1,
      fetch: harness3.mockFetch,
    });

    const DealEvolveV2 = DealEvolveBase.computed((f) => ({
      wonAmt: expr`IF(${f.won},${f.amount},0)`,
    }));
    const CompanyEvolveV2 = CompanyEvolveBase.computed((_f, e) => ({
      totalWon: rollup(e.from(DealEvolveV2, 'company').wonAmt, 'sum'),
    })).computed((f) => ({
      tierLabel: expr`IF(${f.totalWon}>100,'VIP','Std')`,
    }));
    const irEvolve2 = compileDomainSync(
      assembleModel('EvolveChain', [{ CompanyEvolveV2, DealEvolveV2 }])
    );
    const evolved2 = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseEvolve0001',
      ir: irEvolve2,
      prevBindings: provE1.bindings,
      fetch: harness3.mockFetch,
    });
    expect(evolved2.stats.appliedItems).toBe(3);
  });

  it('provisions displayName & label(), executes Command.delete over HTTP, and strips undefined optional query params', async () => {
    const AccountStage = Schema.Literals(['Lead', 'Qualified']);
    const Account = Entity(
      'Account',
      {
        name: Schema.NonEmptyString.pipe(primary, label('客户名称')),
        stage: AccountStage.pipe(label('阶段')),
      },
      { displayName: '客户台账' }
    );
    const deleteAccount = Command.delete('deleteAccount', {
      target: Account,
      guard: (f) => f.stage.eq('Qualified'),
    });
    const deleteLeadOnly = Command.delete('deleteLeadOnly', {
      target: Account,
      guard: (f) => f.stage.eq('Lead'),
    });
    const listAccounts = Query.records('listAccounts', {
      from: Account,
      input: Schema.Struct({ stage: Schema.optional(AccountStage) }),
      where: (f, _e, p) => [f.stage.eq(p.stage)],
    });
    const model = assembleModel('DisplayAndDelete', [
      { Account, deleteAccount, deleteLeadOnly, listAccounts },
    ]);
    const ir = compileDomainSync(model);

    const { calls, mockFetch } = createMockFetchHarness();
    const prov = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseDisp00001',
      ir,
      fetch: mockFetch,
    });

    const createCall = calls.find((c) => c.path === '/api/v2/tables/create')!;
    expect(createCall.body?.name).toBe('客户台账');
    expect(getRecArray(createCall.body, 'fields').map((f) => getStr(f, 'name'))).toEqual([
      '客户名称',
      '阶段',
    ]);
    expect(prov.bindings.entities.Account?.displayName).toBe('客户台账');
    expect(Object.keys(prov.bindings.entities.Account?.fields ?? {})).toEqual(['name', 'stage']);

    const bridge = createRemoteDomainBridge({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseDisp00001',
      ir,
      model,
      bindings: prov.bindings,
      fetch: mockFetch,
    });

    await bridge.executeQuery('listAccounts', { stage: undefined });
    const qCall = calls.find((c) => c.path === '/api/v2/queries/execute')!;
    expect(qCall.body?.parameters).toBeUndefined();

    await expect(
      bridge.executeCommand('deleteLeadOnly', { id: 'rec00000000000009' }, null)
    ).rejects.toThrow('GuardRejected');

    const deleted = await bridge.executeCommand('deleteAccount', { id: 'rec00000000000009' }, null);
    expect(deleted).toEqual({ id: 'rec00000000000009', deleted: true });
    expect(
      calls.some(
        (c) =>
          c.method === 'DELETE' &&
          c.path ===
            `/api/table/${prov.bindings.entities.Account!.tableId}/record/rec00000000000009`
      )
    ).toBe(true);
  });

  it('uses atomic POST /api/v2/tables/createTables in Phase A, falls back on 501, runs Phase B waves concurrently across tables, and seeds by FK wave', async () => {
    const CompanyBase = Entity(
      'Company',
      {
        name: Schema.NonEmptyString.pipe(primary, label('公司名称')),
        parentCompany: Schema.optional(selfRef({ relationship: 'manyOne' })),
        tier: Schema.Literals(['Enterprise', 'SMB']),
      },
      { displayName: '客户公司' }
    );
    const Product = Entity(
      'Product',
      {
        name: Schema.NonEmptyString.pipe(primary),
        unitPrice: Schema.Number,
      },
      { displayName: '产品目录' }
    );
    const DealBase = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        company: ref(CompanyBase),
        product: ref(Product),
        stage: Schema.Literals(['Open', 'Won']),
        qty: Schema.Number,
      },
      { displayName: '销售商机', views: { Board: view.kanban('stage') } }
    );
    const Deal = DealBase.computed((_f, e) => ({
      unitPriceLookup: lookup(e.via('product', Product).unitPrice),
      companyTierLookup: lookup(e.via('company', CompanyBase).tier),
    })).computed((f) => ({
      dealValue: fn.mul(f.qty, f.unitPriceLookup),
    }));
    const Company = CompanyBase.computed((_f, e) => ({
      dealCount: rollup(e.from(Deal, 'company').title, 'countall'),
      totalPipeline: rollup(e.from(Deal, 'company').dealValue, 'sum'),
    })).computed((f) => ({
      accountTier: fn.if(f.totalPipeline.gte(1000), 'Key', 'Normal'),
    }));
    const ProductComputed = Product.computed((_f, e) => ({
      dealCount: rollup(e.from(Deal, 'product').title, 'countall'),
    }));

    const ir = compileDomainSync(
      assembleModel('BatchSpeed', [{ Company, Product: ProductComputed, Deal }])
    );

    // 1. Happy path with atomic POST /api/v2/tables/createTables
    const batchHarness = createMockFetchHarness({ createTablesStatus: 201 });
    let maxFieldConcurrency = 0;
    let inFlightFields = 0;
    const fieldCallLog: Array<{ readonly tableId: string; readonly name: string }> = [];
    let maxSeedWave0Concurrency = 0;
    let inFlightSeedWave0 = 0;
    const seedOrder: string[] = [];
    const tableIdToEntity = new Map<string, string>();

    const instrumentedFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const isFieldPost = method === 'POST' && /^\/api\/table\/[^/]+\/field$/.test(url.pathname);
      const isRecordPost = method === 'POST' && /^\/api\/table\/[^/]+\/record$/.test(url.pathname);
      if (isFieldPost) {
        inFlightFields += 1;
        maxFieldConcurrency = Math.max(maxFieldConcurrency, inFlightFields);
        const parsed: unknown = JSON.parse(String(init!.body));
        fieldCallLog.push({
          tableId: url.pathname.split('/')[3]!,
          name: getStr(parsed, 'name') ?? '',
        });
        await new Promise((r) => setTimeout(r, 8));
      }
      if (isRecordPost) {
        const tblId = url.pathname.split('/')[3]!;
        const eName = tableIdToEntity.get(tblId) ?? tblId;
        seedOrder.push(eName);
        if (eName === 'Company' || eName === 'Product') {
          inFlightSeedWave0 += 1;
          maxSeedWave0Concurrency = Math.max(maxSeedWave0Concurrency, inFlightSeedWave0);
        }
        await new Promise((r) => setTimeout(r, 8));
      }
      try {
        return await batchHarness.mockFetch(input, init);
      } finally {
        if (isFieldPost) inFlightFields -= 1;
        if (isRecordPost) {
          const tblId = url.pathname.split('/')[3]!;
          const eName = tableIdToEntity.get(tblId) ?? tblId;
          if (eName === 'Company' || eName === 'Product') inFlightSeedWave0 -= 1;
        }
      }
    };

    const prov = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseBatch00001',
      ir,
      fetch: instrumentedFetch,
    });
    for (const [eName, b] of Object.entries(prov.bindings.entities)) {
      tableIdToEntity.set(b.tableId, eName);
    }

    expect(prov.stats.tablesCreated).toBe(3);
    expect(prov.stats.phaseBLinksCreated).toBe(0);
    expect(prov.stats.phaseBComputedCreated).toBe(0);
    // 1 single-batch createTables (with inlined computed fields) + 1 kanban view options = 2 HTTP requests
    expect(prov.stats.httpRequests).toBe(2);
    expect(batchHarness.calls.some((c) => c.path === '/api/v2/tables/createTables')).toBe(true);
    expect(batchHarness.calls.some((c) => c.path === '/api/v2/tables/create')).toBe(false);
    expect(batchHarness.calls.some((c) => c.path.startsWith('/api/v2/tables/get'))).toBe(false);
    expect(maxFieldConcurrency).toBe(0);
    expect(fieldCallLog).toHaveLength(0);

    const createTablesBody = batchHarness.calls.find(
      (c) => c.path === '/api/v2/tables/createTables'
    )!.body;
    const createdTables = getRecArray(createTablesBody, 'tables');
    expect(createdTables.map((t) => getStr(t, 'name'))).toEqual([
      '客户公司',
      '产品目录',
      '销售商机',
    ]);
    expect(
      createdTables.flatMap((t) => getRecArray(t, 'fields').map((f) => getStr(f, 'type')))
    ).toEqual(expect.arrayContaining(['link', 'lookup', 'rollup', 'formula']));

    // 2. FK-wave parallel seeding (Company + Product in wave 0 concurrently -> Deal in wave 1)
    const seedRes = await seedDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseBatch00001',
      ir,
      bindings: prov.bindings,
      seeds: {
        Company: [
          { $id: 'hq', name: 'HQ', tier: 'Enterprise' },
          { $id: 'sub', name: 'Sub', parentCompany: 'hq', tier: 'SMB' },
        ],
        Product: [{ $id: 'p1', name: 'Pro', unitPrice: 500 }],
        Deal: [{ title: 'Big', company: 'sub', product: 'p1', stage: 'Won', qty: 3 }],
      },
      fetch: instrumentedFetch,
    });
    expect(seedRes.totalCreated).toBe(4);
    expect(seedRes.totalUpdated).toBe(1);
    expect(maxSeedWave0Concurrency).toBe(2);
    expect(seedOrder.indexOf('Deal')).toBeGreaterThan(seedOrder.indexOf('Company'));
    expect(seedOrder.indexOf('Deal')).toBeGreaterThan(seedOrder.indexOf('Product'));

    // 3. Graceful fallback on 501 Not Implemented
    const fallback501 = createMockFetchHarness({ createTablesStatus: 501 });
    const fallbackProv = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseFallback501',
      ir,
      fetch: fallback501.mockFetch,
    });
    expect(fallbackProv.stats.tablesCreated).toBe(3);
    expect(fallbackProv.stats.phaseBLinksCreated).toBe(1);
    expect(fallback501.calls.filter((c) => c.path === '/api/v2/tables/create')).toHaveLength(3);
  });

  it('blocks Day-2 breaking deletions without allowBreaking and executes computed -> link -> table deletions in order when allowBreaking: true', async () => {
    const harness = createMockFetchHarness({ createTablesStatus: 201 });
    const Company = Entity('Company', {
      name: Schema.NonEmptyString.pipe(primary, label('公司名称')),
    });
    const Campaign = Entity('Campaign', {
      name: Schema.NonEmptyString.pipe(primary, label('市场活动')),
    });
    const DealV1 = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary, label('商机')),
      amount: Schema.Number,
      company: ref(Company, { relationship: 'manyOne' }),
      campaign: ref(Campaign, { relationship: 'manyOne' }),
    }).computed((f, e) => ({
      campaignName: lookup(e.via('campaign', Campaign).name).label('活动名称'),
      bonus: fn.round(f.amount.mul(0.1), 2).pipe(label('奖金')),
    }));

    const v1Ir = compileDomainSync(Model('HttpDay2', { entities: [Company, Campaign, DealV1] }));
    const prov = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseDay2Http01',
      ir: v1Ir,
      fetch: harness.mockFetch,
    });
    expect(harness.tables.size).toBe(3);

    const DealV2 = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary, label('商机')),
      amount: Schema.Number,
      priority: Schema.Literals(['Low', 'High']).pipe(label('优先级')),
      company: ref(Company, { relationship: 'manyOne' }),
    });
    const v2Ir = compileDomainSync(Model('HttpDay2', { entities: [Company, DealV2] }));

    await expect(
      applyDomainPlanToRemoteHttp({
        endpoint: 'https://staging.example.test',
        token: 'tok-test',
        baseId: 'bseDay2Http01',
        ir: v2Ir,
        prevBindings: prov.bindings,
        fetch: harness.mockFetch,
        allowBreaking: false,
      })
    ).rejects.toThrow(/Breaking changes blocked without migration:.*--allow-breaking/);

    const startIdx = harness.calls.length;
    const evolved = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseDay2Http01',
      ir: v2Ir,
      prevBindings: prov.bindings,
      fetch: harness.mockFetch,
      allowBreaking: true,
    });

    expect(evolved.deletedFields).toBe(3);
    expect(evolved.deletedEntities).toBe(1);
    expect(Object.keys(evolved.bindings.entities)).toEqual(['Company', 'Deal']);
    expect(Object.keys(evolved.bindings.entities.Deal!.fields).sort()).toEqual([
      'amount',
      'company',
      'priority',
      'title',
    ]);
    expect(harness.tables.size).toBe(2);
    expect(harness.tables.has(prov.bindings.entities.Campaign!.tableId)).toBe(false);

    const newCalls = harness.calls.slice(startIdx);
    const dealTableId = prov.bindings.entities.Deal!.tableId;
    const campaignTableId = prov.bindings.entities.Campaign!.tableId;
    const deleteFieldPaths = newCalls
      .filter((c) => c.method === 'DELETE' && c.path.includes('/field/'))
      .map((c) => c.path);
    const campaignNameDelIdx = deleteFieldPaths.indexOf(
      `/api/table/${dealTableId}/field/${prov.bindings.entities.Deal!.fields.campaignName}`
    );
    const bonusDelIdx = deleteFieldPaths.indexOf(
      `/api/table/${dealTableId}/field/${prov.bindings.entities.Deal!.fields.bonus}`
    );
    const campaignLinkDelIdx = deleteFieldPaths.indexOf(
      `/api/table/${dealTableId}/field/${prov.bindings.entities.Deal!.fields.campaign}`
    );
    expect(campaignNameDelIdx).toBeGreaterThanOrEqual(0);
    expect(bonusDelIdx).toBeGreaterThanOrEqual(0);
    expect(campaignLinkDelIdx).toBeGreaterThan(campaignNameDelIdx);
    expect(campaignLinkDelIdx).toBeGreaterThan(bonusDelIdx);

    const lastFieldDeleteIdx = newCalls.findLastIndex(
      (c) => c.method === 'DELETE' && c.path.includes('/field/')
    );
    const priorityCreateIdx = newCalls.findIndex(
      (c) => c.method === 'POST' && c.path === `/api/table/${dealTableId}/field`
    );
    const tableDeleteIdx = newCalls.findIndex(
      (c) => c.method === 'DELETE' && c.path === `/api/base/bseDay2Http01/table/${campaignTableId}`
    );
    expect(priorityCreateIdx).toBeGreaterThanOrEqual(0);
    expect(lastFieldDeleteIdx).toBeGreaterThan(priorityCreateIdx);
    expect(tableDeleteIdx).toBeGreaterThan(lastFieldDeleteIdx);
  });

  it('executes exact 5-phase remote evolve order (rename -> create -> formula update BEFORE delete -> computed create -> reverse delete)', async () => {
    const harness = createMockFetchHarness({ createTablesStatus: 201 });
    const Account = Entity('Account', {
      name: Schema.NonEmptyString.pipe(primary, label('客户名称')),
    });
    const LegacyGroup = Entity('LegacyGroup', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const DealV1 = Entity('Deal', {
      title: Schema.NonEmptyString.pipe(primary, label('商机')),
      amount: Schema.Number,
      legacyTag: Schema.optional(Schema.String),
      note: Schema.optional(Schema.String),
      account: ref(Account, { relationship: 'manyOne' }),
      legacyGroup: ref(LegacyGroup, { relationship: 'manyOne' }),
    }).computed((f) => ({
      summary: fn.concat(f.title, ' ', f.legacyTag).label('摘要'),
    }));

    const ir1 = compileDomainSync(
      Model('PhaseOrderHttp', { entities: [Account, LegacyGroup, DealV1] })
    );
    const prov = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bsePhase5Order',
      ir: ir1,
      fetch: harness.mockFetch,
    });

    const NewModule = Entity('AuditTag', {
      code: Schema.NonEmptyString.pipe(primary, label('标签编码')),
    });
    const DealV2 = Entity(
      'Opportunity',
      {
        title: Schema.NonEmptyString.pipe(primary, label('机会名称')),
        amount: Schema.Number,
        memo: Schema.optional(Schema.String).pipe(renamedFrom('note'), label('备注')),
        channel: Schema.Literals(['Direct', 'Partner']),
        account: ref(Account, { relationship: 'manyOne' }),
      },
      { renamedFrom: 'Deal', displayName: '销售机会' }
    ).computed((f) => ({
      summary: fn.concat(f.title, ' [active]').label('摘要'),
      weighted: f.amount.mul(0.8).pipe(label('加权')),
    }));

    const ir2 = compileDomainSync(
      Model('PhaseOrderHttp', { entities: [Account, NewModule, DealV2] })
    );
    const startIdx = harness.calls.length;
    const res = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bsePhase5Order',
      ir: ir2,
      prevBindings: prov.bindings,
      fetch: harness.mockFetch,
      allowBreaking: true,
    });

    expect(res.deletedFields).toBe(2);
    expect(res.deletedEntities).toBe(1);
    expect(Object.keys(res.bindings.entities).sort()).toEqual([
      'Account',
      'AuditTag',
      'Opportunity',
    ]);

    const newCalls = harness.calls.slice(startIdx);
    const tableRenameIdx = newCalls.findIndex(
      (c) => c.method === 'PUT' && c.path.endsWith('/name')
    );
    const fieldRenameIdx = newCalls.findIndex(
      (c) => c.method === 'PATCH' && c.path.includes('/field/') && c.body?.name === '备注'
    );
    const newTableIdx = newCalls.findIndex(
      (c) => c.method === 'POST' && c.path === '/api/v2/tables/create'
    );
    const channelCreateIdx = newCalls.findIndex(
      (c) => c.method === 'POST' && c.path.includes('/field') && c.body?.name === 'channel'
    );
    const formulaUpdateIdx = newCalls.findIndex(
      (c) =>
        c.method === 'PUT' && c.path.includes('/convert') && getStr(c.body, 'type') === 'formula'
    );
    const computedCreateIdx = newCalls.findIndex(
      (c) => c.method === 'POST' && c.path.includes('/field') && c.body?.name === '加权'
    );
    const firstFieldDeleteIdx = newCalls.findIndex(
      (c) => c.method === 'DELETE' && c.path.includes('/field/')
    );
    const tableDeleteIdx = newCalls.findIndex(
      (c) => c.method === 'DELETE' && c.path.includes('/base/bsePhase5Order/table/')
    );

    expect(tableRenameIdx).toBeGreaterThanOrEqual(0);
    expect(fieldRenameIdx).toBeGreaterThan(tableRenameIdx);
    expect(newTableIdx).toBeGreaterThan(fieldRenameIdx);
    expect(channelCreateIdx).toBeGreaterThan(newTableIdx);
    expect(formulaUpdateIdx).toBeGreaterThan(channelCreateIdx);
    expect(computedCreateIdx).toBeGreaterThan(formulaUpdateIdx);
    expect(firstFieldDeleteIdx).toBeGreaterThan(computedCreateIdx);
    expect(tableDeleteIdx).toBeGreaterThan(firstFieldDeleteIdx);
  });

  it('checkpoints bindings per mutation via onPartialBindings and converges idempotently on retry after mid-evolve HTTP failure', async () => {
    const harness = createMockFetchHarness({ createTablesStatus: 201 });
    const LeadV1 = Entity('Lead', {
      title: Schema.NonEmptyString.pipe(primary, label('线索')),
      oldCol: Schema.optional(Schema.String),
    });
    const ExtraV1 = Entity('Extra', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const ir1 = compileDomainSync(Model('CheckpointHttp', { entities: [LeadV1, ExtraV1] }));
    const prov = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseCheckpoint01',
      ir: ir1,
      fetch: harness.mockFetch,
    });

    const LeadV2 = Entity('Lead', {
      title: Schema.NonEmptyString.pipe(primary, label('线索标题')),
      source: Schema.optional(Schema.String),
    });
    const ir2 = compileDomainSync(Model('CheckpointHttp', { entities: [LeadV2] }));

    let failNextDelete = true;
    const faultyFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (
        init?.method === 'DELETE' &&
        url.pathname.includes('/base/bseCheckpoint01/table/') &&
        failNextDelete
      ) {
        failNextDelete = false;
        return new Response(JSON.stringify({ message: 'Transient 500 on table delete' }), {
          status: 500,
        });
      }
      return harness.mockFetch(input, init);
    };

    const checkpoints: DomainBindings[] = [];
    await expect(
      applyDomainPlanToRemoteHttp({
        endpoint: 'https://staging.example.test',
        token: 'tok-test',
        baseId: 'bseCheckpoint01',
        ir: ir2,
        prevBindings: prov.bindings,
        fetch: faultyFetch,
        allowBreaking: true,
        onPartialBindings: (snap) => {
          checkpoints.push(snap);
        },
      })
    ).rejects.toMatchObject({
      status: 500,
      httpStatus: 500,
      _tag: 'InternalError',
      retryable: true,
      message: 'Transient 500 on table delete',
    });

    expect(checkpoints.length).toBeGreaterThanOrEqual(3);
    const lastCheckpoint = checkpoints[checkpoints.length - 1]!;
    // 'source' created, 'title' updated, 'oldCol' deleted, while 'Extra' still present in checkpoint
    expect(lastCheckpoint.entities.Lead!.fields.source).toBeDefined();
    expect(lastCheckpoint.entities.Lead!.fields.oldCol).toBeUndefined();
    expect(lastCheckpoint.entities.Extra).toBeDefined();

    const retryStart = harness.calls.length;
    const resumed = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseCheckpoint01',
      ir: ir2,
      prevBindings: lastCheckpoint,
      fetch: harness.mockFetch,
      allowBreaking: true,
    });
    expect(Object.keys(resumed.bindings.entities)).toEqual(['Lead']);
    expect(resumed.deletedEntities).toBe(1);
    expect(resumed.deletedFields).toBe(0);
    const retryCalls = harness.calls.slice(retryStart);
    expect(retryCalls.filter((c) => c.method === 'POST')).toHaveLength(0);
    expect(retryCalls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });

  it('syncWithLive detects external drift and detaches retained entities with onDelete: retain', async () => {
    const harness = createMockFetchHarness({ createTablesStatus: 201 });
    const Core = Entity('Core', {
      title: Schema.NonEmptyString.pipe(primary, label('标题')),
      keepNum: Schema.Number.pipe(label('数值')),
      droppedCol: Schema.optional(Schema.String),
    });
    const ArchiveLog = Entity('ArchiveLog', {
      entry: Schema.NonEmptyString.pipe(primary),
    });
    const AlreadyGone = Entity('AlreadyGone', {
      code: Schema.NonEmptyString.pipe(primary),
    });

    const ir1 = compileDomainSync(
      Model('SyncWithLiveHttp', { entities: [Core, ArchiveLog, AlreadyGone] })
    );
    const prov = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseSyncLive01',
      ir: ir1,
      fetch: harness.mockFetch,
    });

    // External UI drift on mock server: remove keepNum, add ManualUiCol, remove AlreadyGone table
    const coreTable = harness.tables.get(prov.bindings.entities.Core!.tableId)!;
    coreTable.fields = coreTable.fields.filter(
      (f) => f.id !== prov.bindings.entities.Core!.fields.keepNum
    );
    coreTable.fields.push({ id: 'fldUiManual01', name: 'ManualUiCol', type: 'singleLineText' });
    harness.tables.delete(prov.bindings.entities.AlreadyGone!.tableId);

    const CoreV2 = Entity('Core', {
      title: Schema.NonEmptyString.pipe(primary, label('标题')),
      keepNum: Schema.Number.pipe(label('数值')),
    });
    const ir2 = compileDomainSync(Model('SyncWithLiveHttp', { entities: [CoreV2] }));

    const res = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseSyncLive01',
      ir: ir2,
      prevBindings: prov.bindings,
      fetch: harness.mockFetch,
      allowBreaking: true,
      onDelete: 'retain',
      syncWithLive: true,
    });

    expect(res.retainedEntities).toBe(1);
    expect(res.deletedEntities).toBe(0);
    expect(res.deletedFields).toBe(1);
    expect(Object.keys(res.bindings.entities)).toEqual(['Core']);
    expect(res.bindings.entities.Core!.fields.keepNum).toBeDefined();
    expect(harness.tables.has(prov.bindings.entities.ArchiveLog!.tableId)).toBe(true);
    expect(
      res.plan.items.some(
        (i) => i.level === 'L3' && i.action === 'preserve' && i.fieldName === 'ManualUiCol'
      )
    ).toBe(true);
  });

  it('modern createTables (201) sends symmetricFieldId and inlines lookup/rollup/formulas in 1 HTTP request, while legacy 400 retries with Phase B waves', async () => {
    const Customer = Entity('Customer', {
      name: Schema.NonEmptyString.pipe(primary),
      tier: Schema.Literals(['Free', 'Pro']),
      totalSpend: Schema.Number.pipe(rollup('orders', 'amount', 'sum')),
      netSpend: Schema.Number.pipe(formula('{totalSpend} * 0.9')),
    });
    const Order = Entity('Order', {
      title: Schema.NonEmptyString.pipe(primary),
      amount: Schema.Number,
      customer: ref(Customer, { relationship: 'manyOne' }),
      customerTier: Schema.String.pipe(lookup('customer', 'tier')),
      tierTag: Schema.String.pipe(formula('CONCATENATE({customerTier}, "-", {title})')),
    });
    const ir = compileDomainSync(Model('SingleBatchHttp', { entities: [Customer, Order] }));

    // (a) Modern v2 createTables returns 201 and accepts everything in 1 HTTP call
    const modernHarness = createMockFetchHarness({ createTablesStatus: 201 });
    const modernProv = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseModern01',
      ir,
      fetch: modernHarness.mockFetch,
    });
    expect(modernProv.stats.phaseBComputedCreated).toBe(0);
    expect(modernProv.stats.phaseBLinksCreated).toBe(0);
    expect(modernProv.stats.httpRequests).toBe(1);
    const batchReq = modernHarness.calls.find(
      (c) => c.path === '/api/v2/tables/createTables'
    )!.body;
    const batchTables = getRecArray(batchReq, 'tables');
    const orderFields = getRecArray(
      batchTables.find((t) => getStr(t, 'name') === 'Order'),
      'fields'
    );
    const customerFields = getRecArray(
      batchTables.find((t) => getStr(t, 'name') === 'Customer'),
      'fields'
    );
    const linkField = orderFields.find((f) => getStr(f, 'type') === 'link')!;
    expect(getStr(getRec(linkField, 'options'), 'symmetricFieldId')).toMatch(
      /^fld[a-zA-Z0-9]{16}$/
    );
    expect(orderFields.some((f) => getStr(f, 'type') === 'lookup')).toBe(true);
    expect(orderFields.some((f) => getStr(f, 'type') === 'formula')).toBe(true);
    expect(customerFields.some((f) => getStr(f, 'type') === 'rollup')).toBe(true);
    expect(customerFields.some((f) => getStr(f, 'type') === 'formula')).toBe(true);

    // (b) Legacy server returning 400 on inlined computed payload falls back cleanly to deferred Phase B
    const legacyHarness = createMockFetchHarness({
      createTablesStatus: 201,
      rejectInlineComputedWith: 400,
    });
    const legacyProv = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseLegacy01',
      ir,
      fetch: legacyHarness.mockFetch,
    });
    expect(
      legacyHarness.calls.filter((c) => c.path === '/api/v2/tables/createTables')
    ).toHaveLength(2);
    expect(legacyProv.stats.phaseBComputedCreated).toBe(4);
  });

  it('computes zero-extra-HTTP inline RemoteSyncHealth on provisionDomainToRemoteHttp and applyDomainPlanToRemoteHttp', async () => {
    // 1. Empty model returns clean empty health with 0 HTTP requests
    const emptyIr = compileDomainSync(Model('EmptyHealth', { entities: [] }));
    const emptyHarness = createMockFetchHarness({ createTablesStatus: 201 });
    const emptyProv = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseEmptyHealth',
      ir: emptyIr,
      fetch: emptyHarness.mockFetch,
    });
    expect(emptyProv.health).toEqual({
      ok: true,
      tablesChecked: 0,
      erroredFields: [],
      kanbanViews: [],
    });
    expect(emptyHarness.calls).toHaveLength(0);

    // 2. Healthy batch provision returns health.ok: true + kanban ok: true with 0 extra HTTP calls
    const Task = Entity(
      'Task',
      {
        title: Schema.NonEmptyString.pipe(primary),
        status: Schema.Literals(['Todo', 'Done']),
      },
      { views: { Board: view.kanban('status') } }
    ).computed((f) => ({
      tag: expr`UPPER(${f.title})`,
    }));
    const irHealthy = compileDomainSync(Model('HealthySync', { entities: [Task] }));
    const healthyHarness = createMockFetchHarness({ createTablesStatus: 201 });
    const healthyProv = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseHealthySync',
      ir: irHealthy,
      fetch: healthyHarness.mockFetch,
    });
    expect(healthyProv.stats.httpRequests).toBe(2); // createTables + PATCH kanban options only
    expect(healthyProv.health).toEqual({
      ok: true,
      tablesChecked: 1,
      erroredFields: [],
      kanbanViews: [
        {
          entity: 'Task',
          tableId: healthyProv.bindings.entities.Task!.tableId,
          viewId: healthyProv.bindings.entities.Task!.views.Board!,
          name: 'Board',
          stackFieldId: healthyProv.bindings.entities.Task!.fields.status!,
          ok: true,
        },
      ],
    });

    // 3. Provision detects hasError: true in createTables response AND missing Kanban groupBy with 0 extra HTTP calls
    const BrokenTask = Entity(
      'BrokenTask',
      {
        title: Schema.NonEmptyString.pipe(primary),
      },
      { views: { BoardNoGroup: view.kanban() } }
    ).computed((f) => ({
      brokenFormula: expr`UPPER(${f.title})`,
    }));
    const irBroken = compileDomainSync(Model('BrokenSync', { entities: [BrokenTask] }));
    const brokenBaseHarness = createMockFetchHarness({ createTablesStatus: 201 });
    const brokenCallsBefore: string[] = [];
    const brokenFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      brokenCallsBefore.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      const res = await brokenBaseHarness.mockFetch(input, init);
      if (url.pathname === '/api/v2/tables/createTables') {
        const data: unknown = await res.json();
        const innerData = getRec(data, 'data');
        for (const tbl of getRecArray(innerData, 'tables')) {
          for (const fld of getRecArray(tbl, 'fields')) {
            if (getStr(fld, 'name') === 'brokenFormula') {
              fld.hasError = true;
            }
          }
        }
        return new Response(JSON.stringify(data), { status: 201 });
      }
      return res;
    };
    const brokenProv = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseBrokenSync',
      ir: irBroken,
      fetch: brokenFetch,
    });
    expect(brokenCallsBefore).toEqual(['POST /api/v2/tables/createTables']);
    expect(brokenProv.health.ok).toBe(false);
    expect(brokenProv.health.erroredFields).toEqual([
      {
        entity: 'BrokenTask',
        tableId: brokenProv.bindings.entities.BrokenTask!.tableId,
        fieldId: brokenProv.bindings.entities.BrokenTask!.fields.brokenFormula!,
        fieldName: 'brokenFormula',
        type: 'formula',
        hasError: true,
      },
    ]);
    expect(brokenProv.health.kanbanViews).toEqual([
      {
        entity: 'BrokenTask',
        tableId: brokenProv.bindings.entities.BrokenTask!.tableId,
        viewId: brokenProv.bindings.entities.BrokenTask!.views.BoardNoGroup!,
        name: 'BoardNoGroup',
        stackFieldId: null,
        ok: false,
      },
    ]);

    // 4. Phase B POST /field returning hasError: true is captured on fallback provision
    const Dept = Entity('Dept', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const Staff = Entity(
      'Staff',
      {
        name: Schema.NonEmptyString.pipe(primary),
        dept: ref(Dept),
      },
      { views: { BoardNoGroup: view.kanban() } }
    )
      .computed((_f, e) => ({
        deptName: lookup(e.via('dept', Dept).name),
      }))
      .computed((f) => ({
        brokenFormula: expr`UPPER(${f.deptName})`,
      }));
    const fallbackErrorHarness = createMockFetchHarness({ createTablesStatus: 501 });
    const irPhaseB = compileDomainSync(Model('PhaseBErr', { entities: [Dept, Staff] }));
    const fallbackErrFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const res = await fallbackErrorHarness.mockFetch(input, init);
      if (init?.method === 'POST' && /\/api\/table\/[^/]+\/field$/.test(url.pathname)) {
        const dto: unknown = await res.json();
        if (isPlainRec(dto) && getStr(dto, 'name') === 'brokenFormula') {
          dto.hasError = true;
        }
        return new Response(JSON.stringify(dto), { status: 201 });
      }
      return res;
    };
    const fallbackErrProv = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseFallbackErr',
      ir: irPhaseB,
      fetch: fallbackErrFetch,
    });
    expect(fallbackErrProv.health.ok).toBe(false);
    expect(fallbackErrProv.health.erroredFields).toHaveLength(1);
    expect(fallbackErrProv.health.erroredFields[0]?.fieldName).toBe('brokenFormula');

    // 5. applyDomainPlanToRemoteHttp updates tableFieldsCache on POST/PUT/PATCH and checks new vs unchanged Kanban views with 0 extra HTTP calls
    const TaskV2 = Entity(
      'Task',
      {
        title: Schema.NonEmptyString.pipe(primary),
        status: Schema.Literals(['Todo', 'Done']),
        notes: Schema.optional(Schema.String),
      },
      { views: { Board: view.kanban('status'), NewBrokenBoard: view.kanban() } }
    ).computed((f) => ({
      tag: expr`LOWER(${f.title})`,
    }));
    const irV2 = compileDomainSync(Model('HealthySync', { entities: [TaskV2] }));
    const evolveCalls: string[] = [];
    const evolveFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      evolveCalls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
      const res = await healthyHarness.mockFetch(input, init);
      if (init?.method === 'PUT' && url.pathname.endsWith('/convert')) {
        const dto: unknown = await res.json();
        if (isPlainRec(dto)) {
          dto.hasError = true;
        }
        return new Response(JSON.stringify(dto), { status: 200 });
      }
      return res;
    };
    const evolved = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseHealthySync',
      ir: irV2,
      prevBindings: healthyProv.bindings,
      fetch: evolveFetch,
    });
    // Zero GET /tables/get or /tables/list calls during non-syncWithLive evolve
    expect(evolveCalls.some((c) => c.startsWith('GET '))).toBe(false);
    expect(evolved.health.ok).toBe(false);
    expect(evolved.health.erroredFields).toEqual([
      {
        entity: 'Task',
        tableId: evolved.bindings.entities.Task!.tableId,
        fieldId: evolved.bindings.entities.Task!.fields.tag!,
        fieldName: 'tag',
        type: 'formula',
        hasError: true,
      },
    ]);
    expect(evolved.health.kanbanViews).toEqual([
      {
        entity: 'Task',
        tableId: evolved.bindings.entities.Task!.tableId,
        viewId: evolved.bindings.entities.Task!.views.Board!,
        name: 'Board',
        stackFieldId: evolved.bindings.entities.Task!.fields.status!,
        ok: true,
      },
      {
        entity: 'Task',
        tableId: evolved.bindings.entities.Task!.tableId,
        viewId: evolved.bindings.entities.Task!.views.NewBrokenBoard!,
        name: 'NewBrokenBoard',
        stackFieldId: null,
        ok: false,
      },
    ]);
  });

  it('preserves workflow and routine bindings metadata across initial provision and Day-2 schema evolution', async () => {
    const harness = createMockFetchHarness();
    const ItemV1 = Entity('Item', {
      title: Schema.NonEmptyString.pipe(primary),
    });
    const irV1 = compileDomainSync(Model('PreserveAutoBindings', { entities: [ItemV1] }));
    const prov = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bsePreserveAuto01',
      ir: irV1,
      fetch: harness.mockFetch,
    });
    expect(prov.bindings.workflows).toEqual({});
    expect(prov.bindings.routines).toEqual({});

    const withAutoBindings: DomainBindings = {
      ...prov.bindings,
      workflows: { OnCreate: 'wflKeep001' },
      workflowMeta: {
        OnCreate: {
          id: 'wflKeep001',
          triggerId: 'wtrKeep001',
          nodeIds: { step_0: 'wacKeep001' },
          hash: 'abc123',
          active: true,
          syncedAt: '2026-01-01T00:00:00.000Z',
        },
      },
      routines: { DailyCheck: 'rouKeep001' },
      routineMeta: {
        DailyCheck: {
          id: 'rouKeep001',
          hash: 'def456',
          active: false,
          syncedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    };

    const ItemV2 = Entity('Item', {
      title: Schema.NonEmptyString.pipe(primary),
      notes: Schema.optional(Schema.String),
    });
    const irV2 = compileDomainSync(Model('PreserveAutoBindings', { entities: [ItemV2] }));
    const evolved = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bsePreserveAuto01',
      ir: irV2,
      prevBindings: withAutoBindings,
      fetch: harness.mockFetch,
    });

    expect(evolved.bindings.workflows).toEqual(withAutoBindings.workflows);
    expect(evolved.bindings.workflowMeta).toEqual(withAutoBindings.workflowMeta);
    expect(evolved.bindings.routines).toEqual(withAutoBindings.routines);
    expect(evolved.bindings.routineMeta).toEqual(withAutoBindings.routineMeta);
  });

  it('seedDomainToRemoteHttp resumes idempotently by unique/primary key, skips duplicates, and binds downstream Seed.ref links', async () => {
    const TeamMember = Entity('TeamMember', {
      name: Schema.NonEmptyString.pipe(primary),
      email: Schema.NonEmptyString.pipe(unique),
    });
    const Account = Entity('Account', {
      name: Schema.NonEmptyString.pipe(primary),
      owner: ref(TeamMember, { relationship: 'manyOne' }),
    });

    const ir = compileDomainSync(Model('IdempotentSeed', { entities: [TeamMember, Account] }));
    const bindings: DomainBindings = {
      modelName: 'IdempotentSeed',
      entities: {
        TeamMember: {
          tableId: 'tblMember000000001',
          primaryFieldId: 'fldMemName00000001',
          writeMode: 'open',
          fields: { name: 'fldMemName00000001', email: 'fldMemEmail0000002' },
          fieldMeta: {},
          views: { Grid: 'viwMem000000000001' },
        },
        Account: {
          tableId: 'tblAccount00000001',
          primaryFieldId: 'fldAccName00000001',
          writeMode: 'open',
          fields: { name: 'fldAccName00000001', owner: 'fldAccOwner0000002' },
          fieldMeta: {},
          views: { Grid: 'viwAcc000000000001' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    // Simulate partial prior seed: TeamMember already has Alice & Bob remotely, Account is empty.
    const store = new Map<string, Array<{ id: string; fields: Record<string, unknown> }>>([
      [
        'tblMember000000001',
        [
          {
            id: 'recExistAlice00001',
            fields: { fldMemName00000001: 'Alice', fldMemEmail0000002: 'alice@acme.test' },
          },
          {
            id: 'recExistBob0000002',
            fields: { fldMemName00000001: 'Bob', fldMemEmail0000002: 'bob@acme.test' },
          },
        ],
      ],
      ['tblAccount00000001', []],
    ]);
    let seq = 10;
    const postPaths: string[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const match = url.pathname.match(/^\/api\/table\/([^/]+)\/record$/);
      if (match && method === 'GET') {
        const rows = store.get(match[1]!) ?? [];
        const skip = Number(url.searchParams.get('skip') ?? '0');
        const take = Number(url.searchParams.get('take') ?? '1000');
        return new Response(JSON.stringify({ records: rows.slice(skip, skip + take) }), {
          status: 200,
        });
      }
      if (match && method === 'POST') {
        postPaths.push(url.pathname);
        const body: unknown = JSON.parse(String(init?.body ?? '{}'));
        const created = getRecArray(body, 'records').map((r) => ({
          id: `recNew${String(seq++).padStart(11, '0')}`,
          fields: getRec(r, 'fields') ?? {},
        }));
        store.get(match[1]!)!.push(...created);
        return new Response(JSON.stringify({ records: created }), { status: 201 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const seeds = Seed.dataset([
      Seed.entity(TeamMember, [
        { $id: 'tm_alice', name: 'Alice', email: 'alice@acme.test' },
        { $id: 'tm_bob', name: 'Bob', email: 'bob@acme.test' },
      ]),
      Seed.entity(Account, [
        { $id: 'acc_1', name: 'Acme Corp', owner: Seed.ref('tm_alice') },
        { $id: 'acc_2', name: 'Globex', owner: 'Bob' },
      ]),
    ]);

    const firstResume = await seedDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseResume000000001',
      ir,
      bindings,
      seeds,
      fetch: mockFetch,
    });

    expect(firstResume.totalSkipped).toBe(2);
    expect(firstResume.totalCreated).toBe(2);
    expect(postPaths).toEqual(['/api/table/tblAccount00000001/record']);
    expect(firstResume.recordIdsByEntity.TeamMember?.tm_alice).toBe('recExistAlice00001');
    expect(firstResume.recordIdsByEntity.TeamMember?.tm_bob).toBe('recExistBob0000002');
    const createdAccounts = store.get('tblAccount00000001')!;
    expect(createdAccounts).toHaveLength(2);
    expect(createdAccounts[0]?.fields.fldAccOwner0000002).toEqual({ id: 'recExistAlice00001' });
    expect(createdAccounts[1]?.fields.fldAccOwner0000002).toEqual({ id: 'recExistBob0000002' });

    // Second run is 100% idempotent: skips all 4 rows, issues 0 POSTs.
    postPaths.length = 0;
    const secondRun = await seedDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseResume000000001',
      ir,
      bindings,
      seeds,
      fetch: mockFetch,
    });
    expect(secondRun.totalCreated).toBe(0);
    expect(secondRun.totalSkipped).toBe(4);
    expect(postPaths).toEqual([]);
  });

  it('resolves getRemoteConcurrencyCap() with default 12, env override, and [1, 24] clamping', () => {
    const prev = process.env.TEABLE_DOMAIN_CONCURRENCY;
    try {
      delete process.env.TEABLE_DOMAIN_CONCURRENCY;
      expect(getRemoteConcurrencyCap()).toBe(12);

      for (const invalid of ['', '   ', 'abc', 'NaN', 'Infinity', '12px']) {
        process.env.TEABLE_DOMAIN_CONCURRENCY = invalid;
        expect(getRemoteConcurrencyCap()).toBe(12);
      }

      process.env.TEABLE_DOMAIN_CONCURRENCY = '8';
      expect(getRemoteConcurrencyCap()).toBe(8);

      process.env.TEABLE_DOMAIN_CONCURRENCY = ' 18 ';
      expect(getRemoteConcurrencyCap()).toBe(18);

      process.env.TEABLE_DOMAIN_CONCURRENCY = '9.9';
      expect(getRemoteConcurrencyCap()).toBe(9);

      process.env.TEABLE_DOMAIN_CONCURRENCY = '0';
      expect(getRemoteConcurrencyCap()).toBe(1);

      process.env.TEABLE_DOMAIN_CONCURRENCY = '-5';
      expect(getRemoteConcurrencyCap()).toBe(1);

      process.env.TEABLE_DOMAIN_CONCURRENCY = '25';
      expect(getRemoteConcurrencyCap()).toBe(24);

      process.env.TEABLE_DOMAIN_CONCURRENCY = '100';
      expect(getRemoteConcurrencyCap()).toBe(24);
    } finally {
      if (prev === undefined) delete process.env.TEABLE_DOMAIN_CONCURRENCY;
      else process.env.TEABLE_DOMAIN_CONCURRENCY = prev;
    }
  });

  it('provisions and seeds a 38-table multi-wave graph using configurable concurrency while preserving wave and per-entity sequential order', async () => {
    const prevConcurrency = process.env.TEABLE_DOMAIN_CONCURRENCY;
    delete process.env.TEABLE_DOMAIN_CONCURRENCY;

    try {
      const orgBases = Array.from({ length: 20 }, (_, i) => {
        const idx = String(i + 1).padStart(2, '0');
        return Entity(
          `Org${idx}`,
          {
            name: Schema.NonEmptyString.pipe(primary),
            parent: Schema.optional(selfRef({ relationship: 'manyOne' })),
            status: Schema.Literals(['Active', 'Paused']),
          },
          i < 16 ? { views: { Board: view.kanban('status') } } : undefined
        );
      });

      const teams = Array.from({ length: 12 }, (_, i) => {
        const idx = String(i + 1).padStart(2, '0');
        const orgBase = orgBases[i]!;
        return Entity(`Team${idx}`, {
          name: Schema.NonEmptyString.pipe(primary),
          org: ref(orgBase),
          budget: Schema.Number,
        })
          .computed((_f, e) => ({
            orgStatus: lookup(e.via('org', orgBase).status),
          }))
          .computed((f) => ({
            tag: expr`CONCATENATE(${f.orgStatus}, "-", ${f.name})`,
          }));
      });

      const tasks = Array.from({ length: 6 }, (_, i) => {
        const idx = String(i + 1).padStart(2, '0');
        const team = teams[i]!;
        return Entity(`Task${idx}`, {
          title: Schema.NonEmptyString.pipe(primary),
          team: ref(team),
          hours: Schema.Number,
        })
          .computed((_f, e) => ({
            teamTag: lookup(e.via('team', team).tag),
          }))
          .computed((f) => ({
            effortLabel: expr`CONCATENATE(${f.teamTag}, ":", ${f.hours})`,
          }));
      });

      const orgs = orgBases.map((orgBase, i) => {
        if (i >= 12) return orgBase;
        const team = teams[i]!;
        return orgBase
          .computed((_f, e) => ({
            totalBudget: rollup(e.from(team, 'org').budget, 'sum'),
          }))
          .computed((f) => ({
            tier: fn.if(f.totalBudget.gte(100), 'Large', 'Small'),
          }));
      });

      const ir = compileDomainSync(
        Model('Scale38App', {
          entities: [...orgs, ...teams, ...tasks],
        })
      );
      expect(ir.entities).toHaveLength(38);

      const harness = createMockFetchHarness({
        createTablesStatus: 201,
        rejectInlineComputedWith: 400,
      });

      let inFlightFields = 0;
      let maxFieldConcurrency = 0;
      let inFlightKanban = 0;
      let maxKanbanConcurrency = 0;
      let inFlightSeedWave0 = 0;
      let maxSeedWave0Concurrency = 0;
      let inFlightDeferred = 0;
      let maxDeferredConcurrency = 0;
      let org01DeferredInFlight = 0;
      let org01DeferredOverlap = false;
      let org01DeferredPatches = 0;
      const seedWaveEvents: Array<{ readonly wave: 0 | 1 | 2; readonly phase: 'start' | 'end' }> =
        [];
      const tableToEntity = new Map<string, string>();
      const entityWaveOf = (name: string): 0 | 1 | 2 =>
        name.startsWith('Org') ? 0 : name.startsWith('Team') ? 1 : 2;

      const instrumentedFetch: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const isFieldPost = method === 'POST' && /^\/api\/table\/[^/]+\/field$/.test(url.pathname);
        const isKanbanPatch =
          method === 'PATCH' && /^\/api\/table\/[^/]+\/view\/[^/]+\/options$/.test(url.pathname);
        const isRecordPost =
          method === 'POST' && /^\/api\/table\/[^/]+\/record$/.test(url.pathname);
        const isRecordPatch =
          method === 'PATCH' && /^\/api\/table\/[^/]+\/record$/.test(url.pathname);

        const tblId = url.pathname.split('/')[3] ?? '';
        const entityName = tableToEntity.get(tblId) ?? '';

        if (isFieldPost) {
          inFlightFields += 1;
          maxFieldConcurrency = Math.max(maxFieldConcurrency, inFlightFields);
          await new Promise((r) => setTimeout(r, 12));
        }
        if (isKanbanPatch) {
          inFlightKanban += 1;
          maxKanbanConcurrency = Math.max(maxKanbanConcurrency, inFlightKanban);
          await new Promise((r) => setTimeout(r, 12));
        }
        if (isRecordPost) {
          const wave = entityWaveOf(entityName);
          seedWaveEvents.push({ wave, phase: 'start' });
          if (wave === 0) {
            inFlightSeedWave0 += 1;
            maxSeedWave0Concurrency = Math.max(maxSeedWave0Concurrency, inFlightSeedWave0);
          }
          await new Promise((r) => setTimeout(r, 12));
        }
        if (isRecordPatch) {
          inFlightDeferred += 1;
          maxDeferredConcurrency = Math.max(maxDeferredConcurrency, inFlightDeferred);
          if (entityName === 'Org01') {
            org01DeferredPatches += 1;
            org01DeferredInFlight += 1;
            if (org01DeferredInFlight > 1) org01DeferredOverlap = true;
          }
          await new Promise((r) => setTimeout(r, 12));
        }

        try {
          return await harness.mockFetch(input, init);
        } finally {
          if (isFieldPost) inFlightFields -= 1;
          if (isKanbanPatch) inFlightKanban -= 1;
          if (isRecordPost) {
            const wave = entityWaveOf(entityName);
            if (wave === 0) inFlightSeedWave0 -= 1;
            seedWaveEvents.push({ wave, phase: 'end' });
          }
          if (isRecordPatch) {
            inFlightDeferred -= 1;
            if (entityName === 'Org01') org01DeferredInFlight -= 1;
          }
        }
      };

      const prov = await provisionDomainToRemoteHttp({
        endpoint: 'https://staging.example.test',
        token: 'tok-test',
        baseId: 'bseScale380001',
        ir,
        fetch: instrumentedFetch,
      });

      expect(prov.stats.tablesCreated).toBe(38);
      expect(prov.health.ok).toBe(true);
      expect(prov.health.tablesChecked).toBe(38);
      expect(prov.health.kanbanViews).toHaveLength(16);
      expect(maxFieldConcurrency).toBeGreaterThan(6);
      expect(maxFieldConcurrency).toBeLessThanOrEqual(12);
      expect(maxKanbanConcurrency).toBeGreaterThan(6);
      expect(maxKanbanConcurrency).toBeLessThanOrEqual(12);

      for (const [name, binding] of Object.entries(prov.bindings.entities)) {
        tableToEntity.set(binding.tableId, name);
      }

      const seeds: Record<string, Array<Record<string, unknown>>> = {};
      for (let i = 0; i < 20; i += 1) {
        const idx = String(i + 1).padStart(2, '0');
        const extraDeferred = i === 0 ? 4 : 2;
        seeds[`Org${idx}`] = [
          { $id: 'hq', name: `Org ${idx} HQ`, status: 'Active' },
          ...Array.from({ length: extraDeferred }, (_, j) => ({
            $id: `branch_${j + 1}`,
            name: `Org ${idx} Branch ${j + 1}`,
            parent: 'hq',
            status: 'Paused',
          })),
        ];
      }
      for (let i = 0; i < 12; i += 1) {
        const idx = String(i + 1).padStart(2, '0');
        seeds[`Team${idx}`] = [
          { $id: 't1', name: `Team ${idx} Alpha`, org: 'hq', budget: 150 },
          { $id: 't2', name: `Team ${idx} Beta`, org: 'branch_1', budget: 80 },
        ];
      }
      for (let i = 0; i < 6; i += 1) {
        const idx = String(i + 1).padStart(2, '0');
        seeds[`Task${idx}`] = [
          { title: `Task ${idx} A`, team: 't1', hours: 8 },
          { title: `Task ${idx} B`, team: 't2', hours: 5 },
        ];
      }

      const seedRes = await seedDomainToRemoteHttp({
        endpoint: 'https://staging.example.test',
        token: 'tok-test',
        baseId: 'bseScale380001',
        ir,
        bindings: prov.bindings,
        seeds,
        chunkSize: 2,
        fetch: instrumentedFetch,
      });

      // Orgs: 19*3 + 1*5 = 62, Teams: 12*2 = 24, Tasks: 6*2 = 12 -> 98 created; 19*2 + 4 = 42 deferred
      expect(seedRes.totalCreated).toBe(98);
      expect(seedRes.totalUpdated).toBe(42);
      expect(maxSeedWave0Concurrency).toBeGreaterThan(6);
      expect(maxSeedWave0Concurrency).toBeLessThanOrEqual(12);
      expect(maxDeferredConcurrency).toBeGreaterThan(6);
      expect(maxDeferredConcurrency).toBeLessThanOrEqual(12);
      expect(org01DeferredPatches).toBe(2);
      expect(org01DeferredOverlap).toBe(false);

      const lastWave0End = seedWaveEvents.findLastIndex((e) => e.wave === 0 && e.phase === 'end');
      const firstWave1Start = seedWaveEvents.findIndex((e) => e.wave === 1 && e.phase === 'start');
      const lastWave1End = seedWaveEvents.findLastIndex((e) => e.wave === 1 && e.phase === 'end');
      const firstWave2Start = seedWaveEvents.findIndex((e) => e.wave === 2 && e.phase === 'start');
      expect(firstWave1Start).toBeGreaterThan(lastWave0End);
      expect(firstWave2Start).toBeGreaterThan(lastWave1End);

      // Verify TEABLE_DOMAIN_CONCURRENCY override controls fallback table fetches & seed concurrency
      const fallbackEntities = Array.from({ length: 18 }, (_, i) =>
        Entity(`Simple${String(i + 1).padStart(2, '0')}`, {
          name: Schema.NonEmptyString.pipe(primary),
        })
      );
      const fallbackIr = compileDomainSync(
        Model('FallbackConcurrencyApp', { entities: fallbackEntities })
      );

      const runFallbackWithEnv = async (envValue: string) => {
        process.env.TEABLE_DOMAIN_CONCURRENCY = envValue;
        const fbHarness = createMockFetchHarness({ createTablesStatus: 501 });
        let inFlightGet = 0;
        let maxGetConcurrency = 0;
        const fbFetch: typeof fetch = async (input, init) => {
          const url = new URL(String(input));
          const isTableGet =
            (init?.method ?? 'GET') === 'GET' && url.pathname === '/api/v2/tables/get';
          if (isTableGet) {
            inFlightGet += 1;
            maxGetConcurrency = Math.max(maxGetConcurrency, inFlightGet);
            await new Promise((r) => setTimeout(r, 12));
          }
          try {
            return await fbHarness.mockFetch(input, init);
          } finally {
            if (isTableGet) inFlightGet -= 1;
          }
        };
        const res = await provisionDomainToRemoteHttp({
          endpoint: 'https://staging.example.test',
          token: 'tok-test',
          baseId: `bseFallback${envValue}`,
          ir: fallbackIr,
          fetch: fbFetch,
        });
        expect(res.stats.tablesCreated).toBe(18);
        return maxGetConcurrency;
      };

      const maxHigh = await runFallbackWithEnv('16');
      expect(maxHigh).toBeGreaterThan(12);
      expect(maxHigh).toBeLessThanOrEqual(16);

      const maxLow = await runFallbackWithEnv('3');
      expect(maxLow).toBeLessThanOrEqual(3);
      expect(maxLow).toBeGreaterThanOrEqual(2);
    } finally {
      if (prevConcurrency === undefined) delete process.env.TEABLE_DOMAIN_CONCURRENCY;
      else process.env.TEABLE_DOMAIN_CONCURRENCY = prevConcurrency;
    }
  });

  it('seedDomainToRemoteHttp skips GET /record checks when skipExistingCheck is true', async () => {
    const harness = createMockFetchHarness();
    const Item = Entity('FreshSeedItem', {
      name: Schema.NonEmptyString.pipe(primary),
    });
    const ir = compileDomainSync(Model('SkipGetSeedApp', { entities: [Item] }));
    const prov = await provisionDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseSkipGet00001',
      ir,
      fetch: harness.mockFetch,
    });

    const getPaths: string[] = [];
    const spyingFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if ((init?.method ?? 'GET') === 'GET' && url.pathname.includes('/record')) {
        getPaths.push(url.pathname);
      }
      return harness.mockFetch(input, init);
    };

    const fastSeed = await seedDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseSkipGet00001',
      ir,
      bindings: prov.bindings,
      seeds: { FreshSeedItem: [{ name: 'Alpha' }, { name: 'Beta' }] },
      skipExistingCheck: true,
      fetch: spyingFetch,
    });
    expect(fastSeed.totalCreated).toBe(2);
    expect(getPaths).toEqual([]);
  });

  it('skips 403 APP_MANAGED_RECORD_READ_ONLY when re-seeding auth.profileEntity while still failing on non-auth entities or other 403 errors', async () => {
    const Member = Entity('Member', {
      email: Schema.NonEmptyString.pipe(primary),
      name: Schema.NonEmptyString,
    });
    const Task = Entity('Task', {
      title: Schema.NonEmptyString.pipe(primary),
    });
    const AppAuth = Auth.identity({
      profile: Member,
      emailField: 'email',
      nameField: 'name',
      providers: ['teable'],
    });
    const ir = compileDomainSync(
      Model('ManagedProfileSeedApp', { entities: [Member, Task], auth: AppAuth })
    );
    const bindings: DomainBindings = {
      modelName: ir.modelName,
      entities: {
        Member: {
          tableId: 'tblMember00000001',
          displayName: 'Member',
          writeMode: 'open',
          primaryFieldId: 'fldEmail000000001',
          fields: { email: 'fldEmail000000001', name: 'fldName0000000002' },
          fieldMeta: {
            email: { type: 'singleLineText' },
            name: { type: 'singleLineText' },
          },
          views: { Grid: 'viwMember00000001' },
        },
        Task: {
          tableId: 'tblTask0000000001',
          displayName: 'Task',
          writeMode: 'open',
          primaryFieldId: 'fldTitle000000001',
          fields: { title: 'fldTitle000000001' },
          fieldMeta: { title: { type: 'singleLineText' } },
          views: { Grid: 'viwTask0000000001' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const managed403Fetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if ((init?.method ?? 'GET') === 'GET' && url.pathname.endsWith('/record')) {
        return new Response(JSON.stringify({ records: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if ((init?.method ?? 'GET') === 'POST' && url.pathname.includes('/tblMember00000001/')) {
        return new Response(
          JSON.stringify({
            code: 'APP_MANAGED_RECORD_READ_ONLY',
            message: 'App login profiles can only be created or removed by the App platform',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if ((init?.method ?? 'GET') === 'POST' && url.pathname.includes('/tblTask0000000001/')) {
        return new Response(
          JSON.stringify({
            records: [{ id: 'recTask0000000001', fields: { fldTitle000000001: 'T1' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    };

    const res = await seedDomainToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseManaged001',
      ir,
      bindings,
      seeds: {
        Member: [{ email: 'alice@example.com', name: 'Alice' }],
        Task: [{ title: 'T1' }],
      },
      fetch: managed403Fetch,
    });
    expect(res.totalCreated).toBe(1);
    expect(res.totalSkipped).toBe(1);

    const nonManaged403Fetch: typeof fetch = async (_input, init) => {
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response(JSON.stringify({ records: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ message: 'Forbidden by RBAC' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    await expect(
      seedDomainToRemoteHttp({
        endpoint: 'https://staging.example.test',
        token: 'tok-test',
        baseId: 'bseManaged001',
        ir,
        bindings,
        seeds: { Member: [{ email: 'alice@example.com', name: 'Alice' }] },
        fetch: nonManaged403Fetch,
      })
    ).rejects.toThrow();

    await expect(
      seedDomainToRemoteHttp({
        endpoint: 'https://staging.example.test',
        token: 'tok-test',
        baseId: 'bseManaged001',
        ir,
        bindings,
        seeds: { Task: [{ title: 'T1' }] },
        fetch: async (_input, init) => {
          if ((init?.method ?? 'GET') === 'GET') {
            return new Response(JSON.stringify({ records: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({ code: 'APP_MANAGED_RECORD_READ_ONLY' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      })
    ).rejects.toThrow();
  });

  it('executes Command.custom with CurrentActor, DomainClockService, ctx.now(), and extra layers via createRemoteDomainBridge', async () => {
    const PromoIdSchema = Schema.NonEmptyString.pipe(Schema.brand('PromoId'));
    const PromoExpired = Rejection.define(
      'PromoExpired',
      {
        promoId: PromoIdSchema,
        expiredAt: Schema.String,
      },
      { httpStatus: 422 }
    );
    const PromoAudit = ExternalService.define('PromoAudit', {
      operations: {
        stamp: {
          input: Schema.Struct({ promoId: PromoIdSchema, actorId: UserIdSchema }),
          output: Schema.Struct({ badge: Schema.NonEmptyString }),
        },
      },
    });
    const Promo = Entity('Promo', {
      id: PromoIdSchema,
      title: Schema.NonEmptyString.pipe(primary),
      expiresAt: Schema.String,
      claimedAt: Schema.optional(Schema.String),
      claimedBy: Schema.optional(Schema.String),
      auditNote: Schema.optional(Schema.String),
    });

    const claimPromo = Command.custom('claimPromo', {
      target: Promo,
      input: Schema.Struct({ id: PromoIdSchema }),
      rejects: [PromoExpired],
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const currentActor = yield* CurrentActor;
          const clock = yield* DomainClockService;
          const serviceNow = yield* clock.now();
          const ctxNow = yield* ctx.now();
          const existing = yield* ctx.load(Promo, input.id);
          if (
            existing &&
            typeof existing.expiresAt === 'string' &&
            ctxNow.getTime() > Date.parse(existing.expiresAt)
          ) {
            return yield* Effect.fail(
              new PromoExpired({
                promoId: input.id,
                expiredAt: serviceNow.toISOString(),
              })
            );
          }
          const patched = yield* ctx.patch(Promo, input.id, {
            claimedAt: serviceNow.toISOString(),
            claimedBy: currentActor?.userId ?? 'anonymous',
          });
          return {
            ...patched,
            actorFromService: currentActor?.userId ?? null,
            actorFromCtx: ctx.actor.userId,
            serviceHasMember: Boolean(currentActor?.hasRole('Member')),
            serviceHasAnyAllowed: Boolean(currentActor?.hasRole(['Admin', 'Member'])),
            ctxActorHasMember: ctx.actor.hasRole('Member'),
            ctxHasMember: ctx.hasRole(['Admin', 'Member']),
            ctxHasAdmin: ctx.hasRole('Admin'),
            serviceNowIso: serviceNow.toISOString(),
            ctxNowIso: ctxNow.toISOString(),
          };
        }),
    });

    const claimPromoWithAudit = Command.custom('claimPromoWithAudit', {
      target: Promo,
      input: Schema.Struct({ id: PromoIdSchema }),
      rejects: [PromoExpired],
      decide: (ctx, input) =>
        Effect.gen(function* () {
          const currentActor = yield* CurrentActor;
          const clock = yield* DomainClockService;
          const serviceNow = yield* clock.now();
          const ctxNow = yield* ctx.now();
          const existing = yield* ctx.load(Promo, input.id);
          if (
            existing &&
            typeof existing.expiresAt === 'string' &&
            ctxNow.getTime() > Date.parse(existing.expiresAt)
          ) {
            return yield* Effect.fail(
              new PromoExpired({
                promoId: input.id,
                expiredAt: serviceNow.toISOString(),
              })
            );
          }
          const stamped = yield* PromoAudit.use((svc) =>
            svc.stamp({
              promoId: input.id,
              actorId: currentActor?.userId ?? ctx.actor.userId,
            })
          );
          const patched = yield* ctx.patch(Promo, input.id, {
            claimedAt: serviceNow.toISOString(),
            claimedBy: currentActor?.userId ?? 'anonymous',
            auditNote: `${stamped.badge}@${ctxNow.toISOString()}`,
          });
          return {
            ...patched,
            actorFromService: currentActor?.userId ?? null,
            serviceNowIso: serviceNow.toISOString(),
            ctxNowIso: ctxNow.toISOString(),
          };
        }),
    });

    const model = assembleModel('RemoteCustomDecideApp', [
      { PromoIdSchema, PromoExpired, PromoAudit, Promo, claimPromo, claimPromoWithAudit },
    ]);
    const ir = compileDomainSync(model);
    const bindings: DomainBindings = {
      modelName: ir.modelName,
      entities: {
        Promo: {
          tableId: 'tblPromo000000001',
          primaryFieldId: 'fldPromoTitle0001',
          writeMode: 'open',
          fields: {
            title: 'fldPromoTitle0001',
            expiresAt: 'fldPromoExp000002',
            claimedAt: 'fldPromoClaimAt03',
            claimedBy: 'fldPromoClaimBy04',
            auditNote: 'fldPromoAudit0005',
          },
          fieldMeta: {},
          views: { Grid: 'viwPromo000000001' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const promoId = Schema.decodeUnknownSync(PromoIdSchema)('recPromo000000001');
    const aliceActor: DomainSession = {
      userId: Schema.decodeUnknownSync(UserIdSchema)('usr_alice'),
      roles: [Schema.decodeUnknownSync(RoleNameSchema)('Member')],
    };

    const recordStore = new Map<string, Record<string, unknown>>([
      [
        promoId,
        {
          fldPromoTitle0001: 'Spring Offer',
          fldPromoExp000002: '2026-05-15T00:00:00.000Z',
        },
      ],
    ]);

    const recordFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const match = url.pathname.match(/^\/api\/table\/tblPromo000000001\/record\/([^/]+)$/);
      if (match) {
        const recId = decodeURIComponent(match[1]!);
        const existing = recordStore.get(recId);
        if (!existing) {
          return new Response(JSON.stringify({ message: 'Not found' }), { status: 404 });
        }
        if (method === 'GET') {
          return new Response(JSON.stringify({ id: recId, fields: existing }), { status: 200 });
        }
        if (method === 'PATCH') {
          const parsed: unknown = JSON.parse(String(init?.body ?? '{}'));
          const recordObj = getRec(parsed, 'record');
          const nextFields = getRec(recordObj, 'fields') ?? {};
          const updated = { ...existing, ...nextFields };
          recordStore.set(recId, updated);
          return new Response(JSON.stringify({ id: recId, fields: updated }), { status: 200 });
        }
      }
      return new Response(JSON.stringify({ message: 'Unhandled' }), { status: 404 });
    };

    // 1. Default live clock (no clock override) + authenticated actor vs anonymous
    recordStore.set(promoId, {
      fldPromoTitle0001: 'Always Valid Offer',
      fldPromoExp000002: '2099-01-01T00:00:00.000Z',
    });
    const liveBridge = createRemoteDomainBridge({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseRemoteCustom01',
      ir,
      model,
      bindings,
      fetch: recordFetch,
    });

    const beforeMs = Date.now();
    const liveAuthRes = await liveBridge.executeCommand('claimPromo', { id: promoId }, aliceActor);
    const afterMs = Date.now();
    expect(getStr(liveAuthRes, 'actorFromService')).toBe('usr_alice');
    expect(getStr(liveAuthRes, 'actorFromCtx')).toBe('usr_alice');
    expect(getStr(liveAuthRes, 'claimedBy')).toBe('usr_alice');
    expect(isPlainRec(liveAuthRes) ? liveAuthRes.serviceHasMember : undefined).toBe(true);
    expect(isPlainRec(liveAuthRes) ? liveAuthRes.serviceHasAnyAllowed : undefined).toBe(true);
    expect(isPlainRec(liveAuthRes) ? liveAuthRes.ctxActorHasMember : undefined).toBe(true);
    expect(isPlainRec(liveAuthRes) ? liveAuthRes.ctxHasMember : undefined).toBe(true);
    expect(isPlainRec(liveAuthRes) ? liveAuthRes.ctxHasAdmin : undefined).toBe(false);
    const liveServiceIso = getStr(liveAuthRes, 'serviceNowIso') ?? '';
    const liveCtxIso = getStr(liveAuthRes, 'ctxNowIso') ?? '';
    expect(Date.parse(liveServiceIso)).toBeGreaterThanOrEqual(beforeMs);
    expect(Date.parse(liveServiceIso)).toBeLessThanOrEqual(afterMs);
    expect(Date.parse(liveCtxIso)).toBeGreaterThanOrEqual(beforeMs);
    expect(Date.parse(liveCtxIso)).toBeLessThanOrEqual(afterMs);

    const liveAnonRes = await liveBridge.executeCommand('claimPromo', { id: promoId }, null);
    expect(isPlainRec(liveAnonRes) ? liveAnonRes.actorFromService : undefined).toBeNull();
    expect(getStr(liveAnonRes, 'actorFromCtx')).toBe('system');
    expect(getStr(liveAnonRes, 'claimedBy')).toBe('anonymous');
    expect(isPlainRec(liveAnonRes) ? liveAnonRes.serviceHasMember : undefined).toBe(false);
    expect(isPlainRec(liveAnonRes) ? liveAnonRes.ctxActorHasMember : undefined).toBe(false);
    expect(isPlainRec(liveAnonRes) ? liveAnonRes.ctxHasMember : undefined).toBe(false);

    // 2. Injected mock clock + extra ExternalService layer
    recordStore.set(promoId, {
      fldPromoTitle0001: 'May Offer',
      fldPromoExp000002: '2026-05-15T00:00:00.000Z',
    });
    const mockClock = makeMockClockService({ initialTime: '2026-05-01T00:00:00.000Z' });
    const auditMock = PromoAudit.mockWithRecorder({
      stamp: ({ actorId }) => Effect.succeed({ badge: `verified:${actorId}` }),
    });
    const mockBridge = createRemoteDomainBridge({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseRemoteCustom01',
      ir,
      model,
      bindings,
      fetch: recordFetch,
      clock: mockClock.service,
      layers: [auditMock.layer],
    });

    const beforeExpiryRes = await mockBridge.executeCommand(
      'claimPromoWithAudit',
      { id: promoId },
      aliceActor
    );
    expect(getStr(beforeExpiryRes, 'actorFromService')).toBe('usr_alice');
    expect(getStr(beforeExpiryRes, 'serviceNowIso')).toBe('2026-05-01T00:00:00.000Z');
    expect(getStr(beforeExpiryRes, 'ctxNowIso')).toBe('2026-05-01T00:00:00.000Z');
    expect(getStr(beforeExpiryRes, 'auditNote')).toBe(
      'verified:usr_alice@2026-05-01T00:00:00.000Z'
    );
    expect(auditMock.getCalls()).toHaveLength(1);

    mockClock.advanceByMs(30 * 86_400_000);
    await expect(
      mockBridge.executeCommand('claimPromoWithAudit', { id: promoId }, aliceActor)
    ).rejects.toMatchObject({
      _tag: 'PromoExpired',
    });
  });

  it('plans L1 view update and patches filter on Day-2 applyDomainPlanToRemoteHttp when Grid view gains filter', async () => {
    const DealV1 = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        stage: Schema.Literals(['Discovery', 'ClosedWon', 'ClosedLost']),
      },
      {
        views: {
          'Active Pipeline': view.grid({}),
        },
      }
    );
    const irV1 = compileDomainSync(Model('ViewEvolveTest', { entities: [DealV1] }));
    const prevBindings: DomainBindings = {
      modelName: 'ViewEvolveTest',
      entities: {
        Deal: {
          tableId: 'tblViewEv000000001',
          primaryFieldId: 'fldViewEvTitle0001',
          writeMode: 'open',
          fields: {
            title: 'fldViewEvTitle0001',
            stage: 'fldViewEvStage0002',
          },
          fieldMeta: {
            title: { type: 'singleLineText', displayName: 'title' },
            stage: {
              type: 'singleSelect',
              choices: ['Discovery', 'ClosedWon', 'ClosedLost'],
              displayName: 'stage',
            },
          },
          views: {
            Grid: 'viwGrid00000000001',
            'Active Pipeline': 'viwActive000000002',
          },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const DealV2 = Entity(
      'Deal',
      {
        title: Schema.NonEmptyString.pipe(primary),
        stage: Schema.Literals(['Discovery', 'ClosedWon', 'ClosedLost']),
      },
      {
        views: {
          'Active Pipeline': view.grid({
            filter: [{ field: 'stage', operator: 'isNot', value: 'ClosedLost' }],
          }),
        },
      }
    );
    const irV2 = compileDomainSync(Model('ViewEvolveTest', { entities: [DealV2] }));
    const plan = planDomainChanges(irV2, prevBindings);
    expect(
      plan.items.some((i) => i.action === 'update' && i.target === 'Deal.views.Active Pipeline')
    ).toBe(true);

    const calls: CapturedCall[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const evolved = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseViewEvolve01',
      ir: irV2,
      prevBindings,
      fetch: mockFetch,
    });

    const filterPatch = calls.find(
      (c) =>
        c.method === 'PUT' &&
        c.path === '/api/table/tblViewEv000000001/view/viwActive000000002/filter'
    );
    expect(filterPatch).toBeDefined();
    expect(filterPatch?.body).toMatchObject({
      filter: {
        conjunction: 'and',
        filterSet: [{ fieldId: 'fldViewEvStage0002', operator: 'isNot', value: 'ClosedLost' }],
      },
    });
    expect(evolved.bindings.entities.Deal?.viewMeta?.['Active Pipeline']).toBeDefined();

    // Re-running with identical viewMeta produces zero view updates
    const planNoop = planDomainChanges(irV2, evolved.bindings);
    expect(planNoop.items.filter((i) => i.target.includes('.views.'))).toEqual([]);
    expect(irV1.entities).toHaveLength(1);
  });

  it('rolls back newly created views when filter/sort patch fails and adopts existing matching live views on retry', async () => {
    const InvoiceV1 = Entity('Invoice', {
      invoiceNo: Schema.NonEmptyString.pipe(primary),
      paid: Schema.Boolean,
    });
    const irV1 = compileDomainSync(Model('ViewRollbackV1', { entities: [InvoiceV1] }));
    const prevBindings: DomainBindings = {
      modelName: irV1.modelName,
      baseId: 'bseViewRollback01',
      entities: {
        Invoice: {
          tableId: 'tblInvRollback001',
          primaryFieldId: 'fldInvNo00000001',
          writeMode: 'open',
          fields: {
            invoiceNo: 'fldInvNo00000001',
            paid: 'fldInvPaid000002',
          },
          fieldMeta: {
            invoiceNo: { type: 'singleLineText', displayName: 'invoiceNo' },
            paid: { type: 'checkbox', displayName: 'paid' },
          },
          views: { Grid: 'viwInvGrid000001' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };

    const InvoiceV2 = Entity(
      'Invoice',
      {
        invoiceNo: Schema.NonEmptyString.pipe(primary),
        paid: Schema.Boolean,
      },
      {
        views: {
          UnpaidInvoices: view.grid({
            filter: [{ field: 'paid', operator: 'is', value: false }],
            sort: [{ field: 'invoiceNo', order: 'desc' }],
          }),
        },
      }
    );
    const irV2 = compileDomainSync(Model('ViewRollbackV2', { entities: [InvoiceV2] }));

    // 1. If PUT .../filter fails after POST .../view, the new view is rolled back via DELETE.
    const rollbackCalls: CapturedCall[] = [];
    const rollbackFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      rollbackCalls.push({ method, path: url.pathname, body });
      if (method === 'POST' && url.pathname === '/api/table/tblInvRollback001/view') {
        return new Response(
          JSON.stringify({ id: 'viwOrphanTemp001', name: body!.name, type: body!.type }),
          { status: 201 }
        );
      }
      if (
        method === 'PUT' &&
        url.pathname === '/api/table/tblInvRollback001/view/viwOrphanTemp001/filter'
      ) {
        return new Response(JSON.stringify({ message: 'Invalid record condition operator' }), {
          status: 400,
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    await expect(
      applyDomainPlanToRemoteHttp({
        endpoint: 'https://staging.example.test',
        token: 'tok-test',
        baseId: 'bseViewRollback01',
        ir: irV2,
        prevBindings,
        fetch: rollbackFetch,
      })
    ).rejects.toThrow();

    expect(
      rollbackCalls.some(
        (c) =>
          c.method === 'DELETE' && c.path === '/api/table/tblInvRollback001/view/viwOrphanTemp001'
      )
    ).toBe(true);

    // 2. On syncWithLive, if an existing matching view already exists on the table without being
    // in prevBindings.entities.Invoice.views, adopt it rather than creating "<name> 2".
    const adoptCalls: CapturedCall[] = [];
    const adoptFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      adoptCalls.push({ method, path: url.pathname, body });
      if (method === 'GET' && url.pathname === '/api/base/bseViewRollback01/table') {
        return new Response(JSON.stringify([{ id: 'tblInvRollback001', name: 'Invoice' }]), {
          status: 200,
        });
      }
      if (method === 'GET' && url.pathname === '/api/v2/tables/get') {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              table: {
                id: 'tblInvRollback001',
                baseId: 'bseViewRollback01',
                name: 'Invoice',
                fields: [
                  {
                    id: 'fldInvNo00000001',
                    name: 'invoiceNo',
                    type: 'singleLineText',
                    isPrimary: true,
                  },
                  { id: 'fldInvPaid000002', name: 'paid', type: 'checkbox' },
                ],
                views: [
                  { id: 'viwInvGrid000001', name: 'Grid', type: 'grid' },
                  { id: 'viwPreExisting001', name: 'UnpaidInvoices', type: 'grid' },
                ],
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const adopted = await applyDomainPlanToRemoteHttp({
      endpoint: 'https://staging.example.test',
      token: 'tok-test',
      baseId: 'bseViewRollback01',
      ir: irV2,
      prevBindings,
      syncWithLive: true,
      fetch: adoptFetch,
    });

    expect(adoptCalls.some((c) => c.method === 'POST' && c.path.endsWith('/view'))).toBe(false);
    expect(adopted.bindings.entities.Invoice?.views.UnpaidInvoices).toBe('viwPreExisting001');
    expect(
      adoptCalls.some(
        (c) =>
          c.method === 'PUT' &&
          c.path === '/api/table/tblInvRollback001/view/viwPreExisting001/filter'
      )
    ).toBe(true);
    expect(
      adoptCalls.some(
        (c) =>
          c.method === 'PUT' &&
          c.path === '/api/table/tblInvRollback001/view/viwPreExisting001/sort'
      )
    ).toBe(true);
  });
});
