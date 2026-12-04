import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Schema from 'effect/Schema';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { AMBIENT_MINIMAL_FETCH_DTS } from './__test-helpers__/ambient-framework-shims';
import { standaloneTargetAdapter } from './adapters/standalone';
import {
  Auth,
  Authority,
  Command,
  compileDomainSync,
  count,
  Entity,
  Event,
  id,
  Model,
  Page,
  primary,
  Query,
  QueryLibrary,
  attachments,
  select,
  type DomainBindings,
  type GeneratedFile,
} from './index';

const nodeRequire = createRequire(import.meta.url);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readProp(obj: unknown, key: string): unknown {
  return isPlainRecord(obj) ? obj[key] : undefined;
}

function callFn(fn: unknown, thisArg: unknown, ...args: ReadonlyArray<unknown>): unknown {
  if (typeof fn !== 'function') {
    throw new Error('Expected callable function');
  }
  return Reflect.apply(fn, thisArg, args);
}

function stripTsNoCheck(content: string): string {
  return content.replace(/^\/\/ @ts-nocheck\r?\n/m, '');
}

function typecheckStandaloneSlice(params: {
  readonly tag: string;
  readonly files: ReadonlyArray<GeneratedFile>;
  readonly prefix: 'server/' | 'client/';
  readonly compilerOptions: ts.CompilerOptions;
  readonly ambientDts?: { readonly path: string; readonly content: string };
}): ReadonlyArray<string> {
  const pkgRoot = resolve(import.meta.dirname, '..');
  const virtualRoot = resolve(pkgRoot, `.virtual-standalone-${params.tag}`);
  const tsFiles = params.files.filter(
    (f) => f.path.startsWith(params.prefix) && (f.path.endsWith('.ts') || f.path.endsWith('.d.ts'))
  );
  const contentByAbsPath = new Map<string, string>();
  const rootNames: string[] = [];

  const ambientAbs = params.ambientDts ? resolve(virtualRoot, params.ambientDts.path) : undefined;
  if (params.ambientDts && ambientAbs) {
    contentByAbsPath.set(ambientAbs, params.ambientDts.content);
    rootNames.push(ambientAbs);
  }

  for (const file of tsFiles) {
    const abs = resolve(virtualRoot, file.path);
    contentByAbsPath.set(abs, stripTsNoCheck(file.content));
    rootNames.push(abs);
  }

  const host = ts.createCompilerHost(params.compilerOptions);
  const origGet = host.getSourceFile.bind(host);
  const origExists = host.fileExists.bind(host);
  const origRead = host.readFile.bind(host);
  const origDirExists = host.directoryExists?.bind(host);

  const hasVirtualDir = (dirName: string): boolean => {
    const absDir = resolve(dirName);
    const prefix = absDir.endsWith('/') ? absDir : `${absDir}/`;
    for (const key of contentByAbsPath.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  host.getSourceFile = (fileName, lang, onErr) => {
    const v = contentByAbsPath.get(resolve(fileName));
    return v !== undefined
      ? ts.createSourceFile(fileName, v, lang, undefined, ts.ScriptKind.TS)
      : origGet(fileName, lang, onErr);
  };
  host.fileExists = (fileName) => contentByAbsPath.has(resolve(fileName)) || origExists(fileName);
  host.readFile = (fileName) => contentByAbsPath.get(resolve(fileName)) ?? origRead(fileName);
  host.directoryExists = (dirName) => hasVirtualDir(dirName) || Boolean(origDirExists?.(dirName));

  const program = ts.createProgram(rootNames, params.compilerOptions, host);
  const diagnostics = ts.getPreEmitDiagnostics(program);
  return diagnostics
    .filter((d) => {
      if (!d.file) return true;
      const abs = resolve(d.file.fileName);
      return contentByAbsPath.has(abs) && abs !== ambientAbs;
    })
    .map((d) => {
      if (!d.file) {
        return `global TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
      }
      const pos = d.file.getLineAndCharacterOfPosition(d.start ?? 0);
      return `${d.file.fileName}:${pos.line + 1}:${pos.character + 1} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    });
}

function transpileAndLoad(
  filesByPath: ReadonlyMap<string, GeneratedFile>,
  entryPath: string,
  mocks: Record<string, unknown>,
  cache = new Map<string, Record<string, unknown>>()
): Record<string, unknown> {
  const cached = cache.get(entryPath);
  if (cached) return cached;
  const file = filesByPath.get(entryPath);
  if (!file) throw new Error(`Missing generated file: ${entryPath}`);

  const js = ts.transpileModule(stripTsNoCheck(file.content), {
    fileName: entryPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const exportsObj: Record<string, unknown> = {};
  cache.set(entryPath, exportsObj);
  const dirParts = entryPath.split('/').slice(0, -1);

  const resolveRel = (specifier: string): string => {
    const base = [...dirParts];
    for (const seg of specifier.split('/')) {
      if (seg === '.' || !seg) continue;
      if (seg === '..') base.pop();
      else base.push(seg);
    }
    const joined = base.join('/');
    for (const cand of [joined, `${joined}.ts`, `${joined}.tsx`]) {
      if (filesByPath.has(cand)) return cand;
    }
    throw new Error(`Cannot resolve '${specifier}' from '${entryPath}'`);
  };

  new Function('exports', 'module', 'require', js)(
    exportsObj,
    { exports: exportsObj },
    (id: string) => {
      if (id in mocks) return mocks[id];
      if (id === 'effect' || id.startsWith('effect/')) return nodeRequire(id);
      if (id.startsWith('.')) return transpileAndLoad(filesByPath, resolveRel(id), mocks, cache);
      throw new Error(`Unmocked import '${id}' required by '${entryPath}'`);
    }
  );
  return exportsObj;
}

function encodeBase64UrlBytes(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function signVerifiedHeader(
  sessionToken: string,
  payload: unknown,
  secret: string,
  expMs = Date.now() + 15_000
): Promise<string> {
  const encoder = new TextEncoder();
  const expStr = String(expMs);
  const payloadB64 = encodeBase64UrlBytes(encoder.encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    'raw',
    new Uint8Array(encoder.encode(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign(
    'HMAC',
    key,
    new Uint8Array(encoder.encode(`${sessionToken}.${expStr}.${payloadB64}`))
  );
  return `${expStr}.${payloadB64}.${encodeBase64UrlBytes(new Uint8Array(sigBuf))}`;
}

function buildStandaloneTestModel() {
  const Staff = Entity('Staff', {
    email: Schema.NonEmptyString.pipe(primary),
    name: Schema.NonEmptyString,
    status: select(['Active', 'Disabled']),
    role: select(['Owner', 'Coach']),
  });

  const Deal = Entity('Deal', {
    title: Schema.NonEmptyString.pipe(primary),
    ownerEmail: Schema.String,
    amount: Schema.Number,
    stage: select(['New', 'Qualified', 'Won']),
    files: attachments({ accept: ['image/*', 'application/pdf'], maxFiles: 3, maxSizeMb: 5 }),
  });

  const Note = Entity('Note', {
    body: Schema.NonEmptyString.pipe(primary),
  });

  const EscEvent = Event.recordCreated('EscalatedDeal', Deal);

  const appAuth = Auth.identity({
    providers: ['teable'],
    profile: Staff,
    emailField: 'email',
    roleField: 'role',
  });

  const activeStaffPolicy = Auth.authorize('ActiveStaff', {
    identity: appAuth,
    target: Deal,
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.forbidIf(ctx.actor.profile.status.eq('Disabled'), 'Disabled staff member');
        yield* ctx.allowIf(ctx.actor.hasRole('Owner'));
        yield* ctx.requireActor(ctx.actor.email.isNotEmpty());
        yield* ctx.requireRecord((f) => f.ownerEmail.eq(ctx.actor.email));
      }),
  });

  const adminRole = Authority.role('OwnerAdmin', {
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.grant(Deal, { access: 'editor' });
        yield* ctx.allowNode('app');
      }),
  });

  const listPublicNotes = Query.records('listPublicNotes', {
    from: Note,
    auth: Auth.public(),
  });

  const listDeals = Query.records('listDeals', {
    from: Deal,
    auth: activeStaffPolicy,
  });

  const DealIdSchema = id(Deal);
  const getDealById = Query.records('getDealById', {
    from: Deal,
    auth: activeStaffPolicy,
    input: Schema.Struct({ id: DealIdSchema }),
    where: (f, _e, p) => [f.title.eq(p.id)],
  });

  const dealSummary = Query.aggregate('dealSummary', {
    from: Deal,
    auth: activeStaffPolicy,
    metrics: () => ({ totalCount: count() }),
  });

  const createDeal = Command.create('createDeal', {
    target: Deal,
    auth: activeStaffPolicy,
    emits: [EscEvent],
  });

  const weeklyReport = QueryLibrary.define('weeklyReport', {
    definition: {
      version: 1,
      kind: 'records',
      tableId: Deal,
      select: [{ fieldId: Deal.f.title, alias: 'title' }],
    },
  });

  const HomePage = Page('Home', {
    route: '/',
    title: 'Public Overview',
    auth: Auth.public(),
    queries: { notes: listPublicNotes },
  });

  const DealsPage = Page('Deals', {
    route: '/deals',
    title: 'Deals Console',
    subtitle: 'Active pipeline & live SSE updates',
    primaryEntity: Deal,
    auth: activeStaffPolicy,
    queries: { deals: listDeals, kpis: dealSummary },
    actions: { create: createDeal },
    subscriptions: {
      escalated: {
        on: EscEvent,
        transport: 'sse',
        invalidates: [listDeals, dealSummary],
      },
    },
  });

  const DealDetailPage = Page('DealDetail', {
    route: '/deals/:id',
    title: 'Deal Detail',
    params: Schema.Struct({ id: DealIdSchema }),
    auth: activeStaffPolicy,
    queries: { deal: getDealById },
  });

  const authority = Authority.matrix({
    enabled: true,
    roles: [adminRole],
    defaultRole: adminRole,
  });

  const ir = compileDomainSync(
    Model('StandaloneFullParity', {
      entities: [Staff, Deal, Note],
      auth: appAuth,
      authority,
      events: [EscEvent],
      queries: [listDeals, getDealById, dealSummary, listPublicNotes],
      commands: [createDeal],
      queryLibraries: [weeklyReport],
      pages: [HomePage, DealsPage, DealDetailPage],
    })
  );

  const bindings: DomainBindings = {
    modelName: ir.modelName,
    entities: {
      Staff: {
        tableId: 'tblStaff00000000001',
        primaryFieldId: 'fldStaffEmail000001',
        writeMode: 'open',
        fields: {
          email: 'fldStaffEmail000001',
          name: 'fldStaffName0000002',
          status: 'fldStaffStat0000003',
          role: 'fldStaffRole0000004',
        },
        fieldMeta: {},
        views: {},
      },
      Deal: {
        tableId: 'tblDeal000000000001',
        primaryFieldId: 'fldDealTitle0000001',
        writeMode: 'open',
        fields: {
          title: 'fldDealTitle0000001',
          ownerEmail: 'fldDealOwner0000002',
          amount: 'fldDealAmt000000003',
          stage: 'fldDealStg000000004',
          files: 'fldDealFiles000005',
        },
        fieldMeta: {},
        views: {},
      },
      Note: {
        tableId: 'tblNote000000000001',
        primaryFieldId: 'fldNoteBody00000001',
        writeMode: 'open',
        fields: { body: 'fldNoteBody00000001' },
        fieldMeta: {},
        views: {},
      },
    },
    queries: {
      listDeals: 'listDeals',
      getDealById: 'getDealById',
      dealSummary: 'dealSummary',
      listPublicNotes: 'listPublicNotes',
    },
    queryLibrary: {
      weeklyReport: {
        id: 'qlibWeekly01',
        revision: 1,
        stateVersion: 1,
        hash: 'hash_weekly_01',
        sharedRevision: 1,
        syncedAt: '2026-11-24T00:00:00Z',
      },
    },
    workflows: {},
    routines: {},
  };

  return { ir, bindings };
}

describe('@teable/v2-domain standaloneTargetAdapter', () => {
  const activeServers: Array<{ close: (cb?: () => void) => void }> = [];

  afterEach(async () => {
    while (activeServers.length > 0) {
      const srv = activeServers.pop()!;
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }
  });

  it('emits server/* and zero-dep portable client/* files that compile strictly & separately without node/DOM/framework leaks', () => {
    expect(standaloneTargetAdapter.name).toBe('standalone');
    const { ir, bindings } = buildStandaloneTestModel();
    const files = standaloneTargetAdapter.generate(ir, { bindings });
    const byPath = new Map(files.map((f) => [f.path, f] as const));

    expect(Array.from(byPath.keys())).toEqual(
      expect.arrayContaining([
        'server/_core/runtime.ts',
        'server/_core/remote-bridge.ts',
        'server/_core/effects.ts',
        'server/types.ts',
        'server/meta.ts',
        'server/runtime.ts',
        'server/public-routes.ts',
        'server/auth-meta.ts',
        'server/auth.ts',
        'server/remote-bridge.ts',
        'server/queries.ts',
        'server/actions.ts',
        'server/pages.ts',
        'server/effects.ts',
        'server/query-library.ts',
        'server/handler.ts',
        'server/node-entry.ts',
        'client/types.ts',
        'client/meta.ts',
        'client/realtime.ts',
        'client/sdk.ts',
      ])
    );

    // Zero Next.js, React, TanStack, SvelteKit, directives, or SvelteKit domain:query anywhere
    for (const file of files) {
      expect(file.content, `next import leaked in ${file.path}`).not.toMatch(
        /from\s+['"]next(?:\/[^'"]*)?['"]/
      );
      expect(file.content, `react import leaked in ${file.path}`).not.toMatch(
        /from\s+['"]react(?:-dom)?(?:\/[^'"]*)?['"]/
      );
      expect(file.content, `@tanstack import leaked in ${file.path}`).not.toMatch(
        /from\s+['"]@tanstack\/[^'"]+['"]/
      );
      expect(file.content, `@sveltejs import leaked in ${file.path}`).not.toMatch(
        /from\s+['"]@sveltejs\/[^'"]+['"]/
      );
      expect(file.content, `'use client' leaked in ${file.path}`).not.toMatch(/['"]use client['"]/);
      expect(file.content, `'use server' leaked in ${file.path}`).not.toMatch(/['"]use server['"]/);
      expect(file.content, `domain:query leaked in ${file.path}`).not.toContain('domain:query');
    }

    // Portable client/* files must have zero node:* imports or Node/DOM globals
    const clientFiles = files.filter((f) => f.path.startsWith('client/'));
    for (const cf of clientFiles) {
      expect(cf.content, `node:* import leaked in ${cf.path}`).not.toMatch(/['"]node:[^'"]+['"]/);
      expect(cf.content, `process global leaked in ${cf.path}`).not.toMatch(/\bprocess\./);
      expect(cf.content, `Buffer global leaked in ${cf.path}`).not.toMatch(/\bBuffer\b/);
    }

    const serverConsumer: GeneratedFile = {
      path: 'server/consumer-check.ts',
      content: [
        "import { createDomainFetchHandler } from './handler';",
        "import { createDomainNodeServer, startDomainNodeServer } from './node-entry';",
        "import { requireDomainFetchAccess, runWithDomainRequest, withDomainFetchAuth } from './auth';",
        'export const fetchHandler = createDomainFetchHandler({ corsOrigin: "*" });',
        'export { createDomainNodeServer, startDomainNodeServer, requireDomainFetchAccess, runWithDomainRequest, withDomainFetchAuth };',
      ].join('\n'),
    };

    const clientConsumer: GeneratedFile = {
      path: 'client/consumer-check.ts',
      content: [
        "import * as Schema from 'effect/Schema';",
        "import { createDomainClient, DomainClientError, type DealsPageData } from './sdk';",
        "import { subscribeDomainEvents } from './realtime';",
        "import { DealIdSchema } from './types';",
        'export async function verifyClientTypes() {',
        '  const client = createDomainClient({',
        '    baseUrl: "https://bff.example.test",',
        '    getAuthToken: async () => "tok_123",',
        '    credentials: "include",',
        '    headers: { "x-app": "portable" },',
        '  });',
        '  const dealId = Schema.decodeUnknownSync(DealIdSchema)("d1");',
        '  const meta = await client.getMeta();',
        '  const notes = await client.queries.listPublicNotes();',
        '  const dealById = await client.queries.getDealById({ id: dealId });',
        '  const dealsPage: DealsPageData = await client.pages.Deals();',
        '  const detailPage = await client.pages.DealDetail({ id: dealId });',
        '  const cmdRes = await client.commands.createDeal({ title: "A", ownerEmail: "a@b.c", amount: 10, stage: "New" });',
        '  const unsub1 = client.subscribe("event:EscalatedDeal", { onEvent: (ev) => { void ev; } });',
        '  const unsub2 = subscribeDomainEvents("event:EscalatedDeal", { baseUrl: "https://bff.example.test" });',
        '  unsub1();',
        '  unsub2();',
        '  return { meta, notes, dealById, dealsPage, detailPage, cmdRes, errCtor: DomainClientError };',
        '}',
      ].join('\n'),
    };

    // 1. Strict TS check on server/*
    expect(
      typecheckStandaloneSlice({
        tag: 'server-strict',
        files: [...files, serverConsumer],
        prefix: 'server/',
        compilerOptions: {
          strict: true,
          strictNullChecks: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: ts.ScriptTarget.ESNext,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          noEmit: true,
          skipLibCheck: true,
          lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
          types: ['node'],
        },
      })
    ).toEqual([]);

    // 2. Strict TS check on client/* SEPARATELY without @types/node or lib.dom.d.ts
    expect(
      typecheckStandaloneSlice({
        tag: 'client-strict-portable',
        files: [...files, clientConsumer],
        prefix: 'client/',
        ambientDts: { path: 'client/fetch-minimal.d.ts', content: AMBIENT_MINIMAL_FETCH_DTS },
        compilerOptions: {
          strict: true,
          strictNullChecks: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: ts.ScriptTarget.ESNext,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          noEmit: true,
          skipLibCheck: true,
          lib: ['lib.esnext.d.ts'],
          types: [],
        },
      })
    ).toEqual([]);

    // 3. Minimal empty-ops IR must also compile cleanly with noUnusedLocals/noUnusedParameters
    const Item = Entity('Item', { name: Schema.NonEmptyString.pipe(primary) });
    const emptyIr = compileDomainSync(Model('StandaloneEmptyOps', { entities: [Item] }));
    const emptyFiles = standaloneTargetAdapter.generate(emptyIr, { effectRuntime: false });
    expect(
      typecheckStandaloneSlice({
        tag: 'server-empty',
        files: emptyFiles,
        prefix: 'server/',
        compilerOptions: {
          strict: true,
          strictNullChecks: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: ts.ScriptTarget.ESNext,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          noEmit: true,
          skipLibCheck: true,
          lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
          types: ['node'],
        },
      })
    ).toEqual([]);
    expect(
      typecheckStandaloneSlice({
        tag: 'client-empty',
        files: emptyFiles,
        prefix: 'client/',
        ambientDts: { path: 'client/fetch-minimal.d.ts', content: AMBIENT_MINIMAL_FETCH_DTS },
        compilerOptions: {
          strict: true,
          strictNullChecks: true,
          noUnusedLocals: true,
          noUnusedParameters: true,
          target: ts.ScriptTarget.ESNext,
          module: ts.ModuleKind.ESNext,
          moduleResolution: ts.ModuleResolutionKind.Bundler,
          noEmit: true,
          skipLibCheck: true,
          lib: ['lib.esnext.d.ts'],
          types: [],
        },
      })
    ).toEqual([]);
  }, 30_000);

  it('executes createDomainFetchHandler() + createDomainClient() end-to-end: CORS, AuthN 401, Disabled 403 (noDataLeak), Cookie & Bearer 200, WeakMap dedupe, command + SSE, and node:http', async () => {
    const { ir, bindings } = buildStandaloneTestModel();
    const files = standaloneTargetAdapter.generate(ir, { bindings });
    const byPath = new Map(files.map((f) => [f.path, f] as const));

    const ownerToken = 'aps_owner_token_12345678901234567890';
    const disabledToken = 'aps_disabled_token_12345678901234567';
    let validateCalls = 0;
    let queryExecuteCalls = 0;
    let recordWriteCalls = 0;
    let attachmentUploadCalls = 0;

    const origFetch = globalThis.fetch;
    const mockStandaloneFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/auth/validate-session')) {
        validateCalls += 1;
        const bodyRaw: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const tok = readProp(bodyRaw, 'token');
        if (tok === ownerToken) {
          return new Response(
            JSON.stringify({
              user: { id: 'usr_owner', email: 'owner@crag.test' },
              session: { recordId: 'recStaffOwner' },
            }),
            { status: 200 }
          );
        }
        if (tok === disabledToken) {
          return new Response(
            JSON.stringify({
              user: { id: 'usr_disabled', email: 'disabled@crag.test' },
              session: { recordId: 'recStaffDisabled' },
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ user: null }), { status: 401 });
      }
      if (url.includes('/record/recStaffOwner')) {
        return new Response(
          JSON.stringify({
            id: 'recStaffOwner',
            fields: {
              fldStaffEmail000001: 'owner@crag.test',
              fldStaffName0000002: 'Owner User',
              fldStaffStat0000003: 'Active',
              fldStaffRole0000004: 'Owner',
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/record/recStaffDisabled')) {
        return new Response(
          JSON.stringify({
            id: 'recStaffDisabled',
            fields: {
              fldStaffEmail000001: 'disabled@crag.test',
              fldStaffName0000002: 'Disabled User',
              fldStaffStat0000003: 'Disabled',
              fldStaffRole0000004: 'Coach',
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/v2/queries/execute')) {
        queryExecuteCalls += 1;
        const bodyRaw: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const def = readProp(bodyRaw, 'definition');
        if (readProp(def, 'kind') === 'aggregate') {
          return new Response(JSON.stringify({ ok: true, data: { rows: [{ totalCount: 1 }] } }), {
            status: 200,
          });
        }
        if (readProp(def, 'tableId') === 'tblDeal000000000001') {
          return new Response(
            JSON.stringify({
              ok: true,
              data: {
                rows: [
                  {
                    id: 'recDeal1',
                    title: 'MoonBoard',
                    ownerEmail: 'owner@crag.test',
                    amount: 5000,
                    stage: 'Won',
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
            data: { rows: [{ id: 'recNote1', body: 'Public note' }] },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/attachments/signature')) {
        return new Response(
          JSON.stringify({
            token: 'tok_standalone_01',
            url: '/api/attachments/upload/tok_standalone_01',
            uploadMethod: 'PUT',
            requestHeaders: {},
          }),
          { status: 200 }
        );
      }
      if (url.includes('/api/attachments/upload/tok_standalone_01')) {
        attachmentUploadCalls += 1;
        return new Response('{}', { status: 200 });
      }
      if (url.includes('/api/attachments/notify/tok_standalone_01')) {
        return new Response(
          JSON.stringify({
            path: '/attachments/tok_standalone_01.pdf',
            token: 'tok_standalone_01',
            size: 10,
            mimetype: 'application/pdf',
            presignedUrl: 'https://cdn.test/tok_standalone_01.pdf',
          }),
          { status: 200 }
        );
      }
      if (url.includes('/record') && init?.method === 'POST') {
        recordWriteCalls += 1;
        return new Response(
          JSON.stringify({
            records: [
              {
                id: 'recDeal2',
                fields: {
                  fldDealTitle0000001: 'Kilter',
                  fldDealOwner0000002: 'owner@crag.test',
                  fldDealAmt000000003: 1200,
                  fldDealStg000000004: 'New',
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    };
    globalThis.fetch = mockStandaloneFetch;

    const origEnv = {
      TEABLE_API_URL: process.env.TEABLE_API_URL,
      TEABLE_API_TOKEN: process.env.TEABLE_API_TOKEN,
      TEABLE_APP_ID: process.env.TEABLE_APP_ID,
      TEABLE_BASE_ID: process.env.TEABLE_BASE_ID,
      DOMAIN_AUTH_OFFLINE_VERIFY: process.env.DOMAIN_AUTH_OFFLINE_VERIFY,
    };
    process.env.TEABLE_API_URL = 'https://teable.test';
    process.env.TEABLE_API_TOKEN = 'pat_test_secret_123456';
    process.env.TEABLE_APP_ID = 'appTest01';
    process.env.TEABLE_BASE_ID = 'bseTest01';
    delete process.env.DOMAIN_AUTH_OFFLINE_VERIFY;

    try {
      const nodeAsyncHooks = await import('node:async_hooks');
      const nodeHttp = await import('node:http');
      const serverMocks: Record<string, unknown> = {
        'node:async_hooks': nodeAsyncHooks,
        'node:http': nodeHttp,
      };
      const serverCache = new Map<string, Record<string, unknown>>();
      const handlerMod = transpileAndLoad(byPath, 'server/handler.ts', serverMocks, serverCache);
      const nodeEntryMod = transpileAndLoad(
        byPath,
        'server/node-entry.ts',
        serverMocks,
        serverCache
      );
      const createHandlerRaw: unknown = callFn(handlerMod.createDomainFetchHandler, undefined, {
        corsOrigin: ['https://nsh.dev', 'https://mobile.app'],
        extraRoutes: ({
          method,
          segments,
        }: {
          readonly method: string;
          readonly segments: ReadonlyArray<string>;
        }) => {
          if (method === 'POST' && segments[0] === 'custom' && segments[1] === 'hook') {
            return Response.json({ ok: true, hook: 'custom-hook-ready' });
          }
          return undefined;
        },
      });
      const handler = async (request: Request): Promise<Response> => {
        const res = await Promise.resolve(callFn(createHandlerRaw, undefined, request));
        if (!(res instanceof Response)) throw new Error('Expected Response from fetch handler');
        return res;
      };

      const clientCache = new Map<string, Record<string, unknown>>();
      const sdkMod = transpileAndLoad(byPath, 'client/sdk.ts', {}, clientCache);
      type StandaloneClientShape = {
        readonly queries: {
          readonly listPublicNotes: () => Promise<ReadonlyArray<{ id: string; body: string }>>;
          readonly listDeals: () => Promise<
            ReadonlyArray<{ id: string; title: string; amount: number }>
          >;
        };
        readonly pages: {
          readonly Deals: () => Promise<{
            readonly deals: ReadonlyArray<{ id: string; title: string }>;
            readonly kpis: ReadonlyArray<{ totalCount: number | null }>;
          }>;
        };
        readonly commands: {
          readonly createDeal: (input: {
            readonly title: string;
            readonly ownerEmail: string;
            readonly amount: number;
            readonly stage: string;
          }) => Promise<{
            readonly ok: boolean;
            readonly data?: Record<string, unknown>;
            readonly error?: { readonly _tag: string; readonly message: string };
          }>;
        };
        readonly getMeta: () => Promise<unknown>;
        readonly callQuery: (
          name: string,
          input?: Readonly<Record<string, unknown>>
        ) => Promise<ReadonlyArray<unknown>>;
        readonly callPage: (
          name: string,
          params?: Readonly<Record<string, unknown>>
        ) => Promise<unknown>;
        readonly callCommand: (
          name: string,
          input?: unknown
        ) => Promise<{ readonly ok: boolean; readonly data?: Record<string, unknown> }>;
        readonly uploadAttachment: (input: {
          readonly entity: string;
          readonly field: string;
          readonly bytes?: Uint8Array | ArrayBuffer;
          readonly fileName?: string;
          readonly contentType?: string;
          readonly recordId?: string;
          readonly existingCount?: number;
        }) => Promise<unknown>;
        readonly subscribe: (
          channel: string,
          opts: {
            readonly onOpen?: () => void;
            readonly onEvent?: (payload: unknown) => void;
            readonly onError?: (err: unknown) => void;
          }
        ) => () => void;
      };
      const wrapClient = (raw: unknown): StandaloneClientShape => {
        const queriesObj = readProp(raw, 'queries');
        const pagesObj = readProp(raw, 'pages');
        const cmdsObj = readProp(raw, 'commands');
        return {
          queries: {
            listPublicNotes: async () => {
              const r = await Promise.resolve(
                callFn(readProp(queriesObj, 'listPublicNotes'), queriesObj)
              );
              return Array.isArray(r) ? r : [];
            },
            listDeals: async () => {
              const r = await Promise.resolve(
                callFn(readProp(queriesObj, 'listDeals'), queriesObj)
              );
              return Array.isArray(r) ? r : [];
            },
          },
          pages: {
            Deals: async () => {
              const r = await Promise.resolve(callFn(readProp(pagesObj, 'Deals'), pagesObj));
              const rec = isPlainRecord(r) ? r : {};
              return {
                deals: Array.isArray(rec.deals) ? rec.deals : [],
                kpis: Array.isArray(rec.kpis) ? rec.kpis : [],
              };
            },
          },
          commands: {
            createDeal: async (input) => {
              const r = await Promise.resolve(
                callFn(readProp(cmdsObj, 'createDeal'), cmdsObj, input)
              );
              const rec = isPlainRecord(r) ? r : {};
              const errObj = readProp(rec, 'error');
              return {
                ok: rec.ok === true,
                ...(isPlainRecord(rec.data) ? { data: rec.data } : {}),
                ...(isPlainRecord(errObj)
                  ? {
                      error: {
                        _tag: String(errObj._tag ?? ''),
                        message: String(errObj.message ?? ''),
                      },
                    }
                  : {}),
              };
            },
          },
          getMeta: () => Promise.resolve(callFn(readProp(raw, 'getMeta'), raw)),
          callQuery: async (name, input) => {
            const r = await Promise.resolve(callFn(readProp(raw, 'callQuery'), raw, name, input));
            return Array.isArray(r) ? r : [];
          },
          callPage: (name, params) =>
            Promise.resolve(callFn(readProp(raw, 'callPage'), raw, name, params)),
          callCommand: async (name, input) => {
            const r = await Promise.resolve(callFn(readProp(raw, 'callCommand'), raw, name, input));
            const rec = isPlainRecord(r) ? r : {};
            return {
              ok: rec.ok === true,
              ...(isPlainRecord(rec.data) ? { data: rec.data } : {}),
            };
          },
          uploadAttachment: (input) =>
            Promise.resolve(callFn(readProp(raw, 'uploadAttachment'), raw, input)),
          subscribe: (channel, opts) => {
            const unsub = callFn(readProp(raw, 'subscribe'), raw, channel, opts);
            return () => {
              if (typeof unsub === 'function') Reflect.apply(unsub, undefined, []);
            };
          },
        };
      };
      const createDomainClient = (cfg: {
        readonly baseUrl: string;
        readonly fetch?: typeof fetch;
        readonly getAuthToken?: () => string | null | Promise<string | null>;
        readonly credentials?: RequestCredentials;
        readonly headers?: Record<string, string>;
      }): StandaloneClientShape => wrapClient(callFn(sdkMod.createDomainClient, undefined, cfg));
      const DomainClientErrorCtor = sdkMod.DomainClientError;

      const handlerFetch: typeof fetch = async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return handler(req);
      };

      // 1. CORS preflight (OPTIONS) + origin enforcement + healthz + meta + extension hook
      const preflightRes = await handler(
        new Request('https://bff.test/api/domain/query/listDeals', {
          method: 'OPTIONS',
          headers: { origin: 'https://nsh.dev' },
        })
      );
      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get('access-control-allow-origin')).toBe('https://nsh.dev');
      expect(preflightRes.headers.get('access-control-allow-credentials')).toBe('true');

      const disallowedRes = await handler(
        new Request('https://bff.test/healthz', { headers: { origin: 'https://evil.test' } })
      );
      expect(disallowedRes.status).toBe(200);
      expect(disallowedRes.headers.get('access-control-allow-origin')).toBeNull();
      expect(disallowedRes.headers.get('vary')).toBe('Origin');

      const healthRes = await handler(
        new Request('https://bff.test/healthz', { headers: { origin: 'https://nsh.dev' } })
      );
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('access-control-allow-origin')).toBe('https://nsh.dev');
      expect(await healthRes.json()).toMatchObject({
        ok: true,
        status: 'ok',
        modelName: 'StandaloneFullParity',
      });

      const hookRes = await handler(
        new Request('https://bff.test/api/domain/custom/hook', { method: 'POST' })
      );
      expect(hookRes.status).toBe(200);
      expect(await hookRes.json()).toEqual({ ok: true, hook: 'custom-hook-ready' });

      // 2. Portable Client SDK: getMeta + public query 200 + raw callQuery/callPage (0 validate-session calls)
      let currentToken: string | null = null;
      const client = createDomainClient({
        baseUrl: 'https://bff.test',
        fetch: handlerFetch,
        getAuthToken: () => currentToken,
      });

      const meta = await client.getMeta();
      expect(readProp(meta, 'modelName')).toBe('StandaloneFullParity');
      expect(readProp(meta, 'authEnabled')).toBe(true);
      expect(readProp(meta, 'channels')).toEqual(['event:EscalatedDeal']);

      const publicNotes = await client.queries.listPublicNotes();
      expect(publicNotes).toEqual([{ id: 'recNote1', body: 'Public note' }]);
      expect(await client.callQuery('listPublicNotes')).toEqual([
        { id: 'recNote1', body: 'Public note' },
      ]);
      expect(await client.callPage('Home')).toEqual({
        notes: [{ id: 'recNote1', body: 'Public note' }],
      });
      expect(validateCalls).toBe(0);

      // 3. Unauth protected query -> 401 + zero query execution (noDataLeak)
      queryExecuteCalls = 0;
      let caught401: unknown;
      try {
        await client.queries.listDeals();
      } catch (err) {
        caught401 = err;
      }
      expect(caught401).toBeInstanceOf(DomainClientErrorCtor);
      expect(caught401).toMatchObject({ status: 401, _tag: 'Unauthorized' });
      expect(queryExecuteCalls).toBe(0);

      // 4. Disabled staff -> 403 + zero query/write execution (noDataLeak)
      currentToken = disabledToken;
      queryExecuteCalls = 0;
      recordWriteCalls = 0;
      let caught403: unknown;
      try {
        await client.queries.listDeals();
      } catch (err) {
        caught403 = err;
      }
      expect(caught403).toBeInstanceOf(DomainClientErrorCtor);
      expect(caught403).toMatchObject({
        status: 403,
        _tag: 'Forbidden',
        message: 'Disabled staff member',
      });
      expect(queryExecuteCalls).toBe(0);

      // Verify raw 403 payload contains no data/rows keys
      const raw403Res = await handler(
        new Request('https://bff.test/api/domain/query/listDeals', {
          headers: { authorization: `Bearer ${disabledToken}` },
        })
      );
      expect(raw403Res.status).toBe(403);
      const raw403Body: unknown = await raw403Res.json();
      expect(readProp(raw403Body, 'ok')).toBe(false);
      expect(readProp(raw403Body, 'data')).toBeUndefined();
      expect(readProp(raw403Body, 'rows')).toBeUndefined();

      const disabledCmdRes = await client.commands.createDeal({
        title: 'Blocked',
        ownerEmail: 'disabled@crag.test',
        amount: 100,
        stage: 'New',
      });
      expect(disabledCmdRes.ok).toBe(false);
      expect(disabledCmdRes.error?._tag).toBe('Forbidden');
      expect(recordWriteCalls).toBe(0);

      // 5. Active owner query 200 via Authorization: Bearer ... + WeakMap dedupe on 2-query Deals page
      currentToken = ownerToken;
      validateCalls = 0;
      const ownerDeals = await client.queries.listDeals();
      expect(ownerDeals).toEqual([
        {
          id: 'recDeal1',
          title: 'MoonBoard',
          ownerEmail: 'owner@crag.test',
          amount: 5000,
          stage: 'Won',
        },
      ]);
      expect(validateCalls).toBe(1);

      const dealsPage = await client.pages.Deals();
      expect(dealsPage.deals).toHaveLength(1);
      expect(dealsPage.kpis).toEqual([{ totalCount: 1 }]);
      expect(validateCalls).toBe(2);

      // 6. Active owner query 200 via Cookie: app_session=... (no Authorization header)
      const cookieClient = createDomainClient({
        baseUrl: 'https://bff.test',
        fetch: handlerFetch,
        headers: { cookie: `theme=dark; app_session=${encodeURIComponent(ownerToken)}` },
      });
      const cookieDeals = await cookieClient.queries.listDeals();
      expect(cookieDeals).toHaveLength(1);
      expect(validateCalls).toBe(3);

      // Also verify x-teable-verified-session HMAC skips validate-session RTT
      const signedVerified = await signVerifiedHeader(
        ownerToken,
        {
          user: { id: 'usr_owner', email: 'owner@crag.test' },
          session: { recordId: 'recStaffOwner' },
        },
        process.env.TEABLE_API_TOKEN!
      );
      const verifiedRes = await handler(
        new Request('https://bff.test/api/domain/query/listDeals', {
          headers: {
            cookie: `app_session=${ownerToken}`,
            'x-teable-verified-session': signedVerified,
          },
        })
      );
      expect(verifiedRes.status).toBe(200);
      expect(validateCalls).toBe(3);

      // 7. Command 200 + live SSE event emission received by portable client
      const receivedEvents: unknown[] = [];
      let sseOpened = false;
      const unsubscribe = client.subscribe('event:EscalatedDeal', {
        onOpen: () => {
          sseOpened = true;
        },
        onEvent: (payload) => {
          receivedEvents.push(payload);
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(sseOpened).toBe(true);

      const createRes = await client.commands.createDeal({
        title: 'Kilter',
        ownerEmail: 'owner@crag.test',
        amount: 1200,
        stage: 'New',
      });
      expect(createRes.ok).toBe(true);
      expect(createRes.data).toMatchObject({ id: 'recDeal2', title: 'Kilter' });

      const rawCmdRes = await client.callCommand('createDeal', {
        title: 'Moon2',
        ownerEmail: 'owner@crag.test',
        amount: 1500,
        stage: 'New',
      });
      expect(rawCmdRes.ok).toBe(true);

      await new Promise((r) => setTimeout(r, 20));
      expect(receivedEvents).toHaveLength(2);
      expect(receivedEvents[0]).toMatchObject({
        command: 'createDeal',
        data: { id: 'recDeal2', title: 'Kilter' },
      });
      unsubscribe();

      // 7b. POST /api/domain/attachment/upload via portable client (401 / 403 / 415 / 200)
      attachmentUploadCalls = 0;
      currentToken = null;
      await expect(
        client.uploadAttachment({
          entity: 'Deal',
          field: 'files',
          fileName: 'spec.pdf',
          contentType: 'application/pdf',
          bytes: new Uint8Array([37, 80, 68, 70]),
        })
      ).rejects.toMatchObject({ status: 401, _tag: 'Unauthorized' });
      expect(attachmentUploadCalls).toBe(0);

      currentToken = disabledToken;
      await expect(
        client.uploadAttachment({
          entity: 'Deal',
          field: 'files',
          fileName: 'spec.pdf',
          contentType: 'application/pdf',
          bytes: new Uint8Array([37, 80, 68, 70]),
        })
      ).rejects.toMatchObject({ status: 403, _tag: 'Forbidden', message: 'Disabled staff member' });
      expect(attachmentUploadCalls).toBe(0);

      currentToken = ownerToken;
      await expect(
        client.uploadAttachment({
          entity: 'Deal',
          field: 'files',
          fileName: 'malware.exe',
          contentType: 'application/x-msdownload',
          bytes: new Uint8Array([1, 2, 3]),
        })
      ).rejects.toMatchObject({ status: 415, _tag: 'UnsupportedMediaType' });
      expect(attachmentUploadCalls).toBe(0);

      const uploadedAtt = await client.uploadAttachment({
        entity: 'Deal',
        field: 'files',
        fileName: 'drawing.pdf',
        contentType: 'application/pdf',
        bytes: new TextEncoder().encode('%PDF-1.4\nok'),
      });
      expect(uploadedAtt).toMatchObject({
        id: 'att_tok_standalo',
        name: 'drawing.pdf',
        token: 'tok_standalone_01',
        mimetype: 'application/pdf',
        presignedUrl: 'https://cdn.test/tok_standalone_01.pdf',
      });
      expect(attachmentUploadCalls).toBe(1);

      const authMod = transpileAndLoad(byPath, 'server/auth.ts', serverMocks, serverCache);
      const directSession = await Promise.resolve(
        callFn(
          authMod.requireDomainFetchAccess,
          undefined,
          new Request('https://bff.test/custom', {
            headers: { authorization: `Bearer ${ownerToken}` },
          }),
          { mode: 'required', roles: [] }
        )
      );
      expect(readProp(directSession, 'userId')).toBe('usr_owner');

      // 8. Runnable node:http entry server handles real HTTP JSON + SSE over loopback
      const rawSrv: unknown = callFn(nodeEntryMod.createDomainNodeServer, undefined, {
        corsOrigin: '*',
      });
      if (
        !isPlainRecord(rawSrv) ||
        typeof rawSrv.listen !== 'function' ||
        typeof rawSrv.address !== 'function' ||
        typeof rawSrv.close !== 'function'
      ) {
        throw new Error('Expected node HTTP server');
      }
      const srvListen = rawSrv.listen;
      const srvAddress = rawSrv.address;
      const srvClose = rawSrv.close;
      const srv = {
        listen: (port: number, host: string, cb: () => void) =>
          Reflect.apply(srvListen, rawSrv, [port, host, cb]),
        address: (): { readonly port: number } | string | null => {
          const a: unknown = Reflect.apply(srvAddress, rawSrv, []);
          if (typeof a === 'string' || a === null) return a;
          return isPlainRecord(a) && typeof a.port === 'number' ? { port: a.port } : null;
        },
        close: (cb?: () => void) => Reflect.apply(srvClose, rawSrv, [cb]),
      };
      activeServers.push(srv);
      await new Promise<void>((resolveListen) => srv.listen(0, '127.0.0.1', resolveListen));
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const httpClient = createDomainClient({
        baseUrl: `http://127.0.0.1:${port}`,
        fetch: origFetch,
        getAuthToken: () => ownerToken,
      });
      const httpEvents: unknown[] = [];
      const unsubHttp = httpClient.subscribe('event:EscalatedDeal', {
        onEvent: (p) => httpEvents.push(p),
      });
      await new Promise((r) => setTimeout(r, 30));
      const httpQueryRows = await httpClient.queries.listDeals();
      expect(httpQueryRows).toHaveLength(1);
      const httpCmdRes = await httpClient.commands.createDeal({
        title: 'Tension',
        ownerEmail: 'owner@crag.test',
        amount: 900,
        stage: 'New',
      });
      expect(httpCmdRes.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      expect(httpEvents).toHaveLength(1);
      unsubHttp();

      // 9. Verify portable EventSource transport branch when globalThis.EventSource exists
      const realtimeMod = transpileAndLoad(byPath, 'client/realtime.ts', {}, clientCache);
      const subscribeDomainEvents = (
        ch: string,
        opts: {
          readonly baseUrl: string;
          readonly credentials?: RequestCredentials;
          readonly onOpen?: () => void;
          readonly onEvent?: (p: unknown) => void;
        }
      ): (() => void) => {
        const res = callFn(realtimeMod.subscribeDomainEvents, undefined, ch, opts);
        return () => {
          if (typeof res === 'function') Reflect.apply(res, undefined, []);
        };
      };
      const esInstances: Array<{
        readonly url: string;
        readonly init?: unknown;
        onmessage: ((ev: { data: unknown }) => void) | null;
        onopen: (() => void) | null;
        closed: boolean;
        close(): void;
      }> = [];
      const globalRec: Record<string, unknown> = globalThis;
      const hadEventSource = 'EventSource' in globalRec;
      const origEventSource = globalRec['EventSource'];
      globalRec['EventSource'] = class MockEventSource {
        onmessage: ((ev: { data: unknown }) => void) | null = null;
        onerror: ((ev: unknown) => void) | null = null;
        onopen: (() => void) | null = null;
        closed = false;
        constructor(
          readonly url: string,
          readonly init?: unknown
        ) {
          esInstances.push(this);
        }
        close() {
          this.closed = true;
        }
      };
      try {
        const esEvents: unknown[] = [];
        const unsubEs = subscribeDomainEvents('event:EscalatedDeal', {
          baseUrl: 'https://bff.test',
          credentials: 'include',
          onEvent: (p) => esEvents.push(p),
        });
        expect(esInstances).toHaveLength(1);
        expect(esInstances[0]!.url).toBe(
          'https://bff.test/api/domain/events/event%3AEscalatedDeal'
        );
        expect(esInstances[0]!.init).toEqual({ withCredentials: true });
        esInstances[0]!.onmessage?.({
          data: JSON.stringify({ command: 'createDeal', data: { id: 'es1' } }),
        });
        expect(esEvents).toEqual([{ command: 'createDeal', data: { id: 'es1' } }]);
        unsubEs();
        expect(esInstances[0]!.closed).toBe(true);
      } finally {
        if (!hadEventSource) {
          delete globalRec['EventSource'];
        } else {
          globalRec['EventSource'] = origEventSource;
        }
      }
    } finally {
      globalThis.fetch = origFetch;
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
