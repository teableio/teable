import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Schema from 'effect/Schema';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AMBIENT_ALL_FRAMEWORKS_DTS } from './__test-helpers__/ambient-framework-shims';
import * as TeableCore from './core';
import { compileDomain } from './core/compiler';
import { compileEntityFieldsFromSchema } from './core/schema-ast';
import { NEXTJS_RUNTIME_TEMPLATES } from './generated/nextjs-runtime-templates';
import {
  attachment,
  attachments,
  Auth,
  Command,
  compileDomainSync,
  DomainCompileError,
  Entity,
  generateTargetArtifacts,
  id,
  Model,
  Page,
  primary,
  Query,
  select,
  type CompiledDomainIR,
  type DomainBindings,
  type GeneratedFile,
} from './index';

const nodeRequire = createRequire(import.meta.url);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getFn(
  mod: Readonly<Record<string, unknown>>,
  name: string
): (...args: unknown[]) => unknown {
  const candidate = mod[name];
  if (typeof candidate !== 'function') {
    throw new Error(`Expected function export '${name}'`);
  }
  return (...args: unknown[]) => Reflect.apply(candidate, undefined, args);
}

function loadNextRuntimeTemplates(): {
  readonly runtimeMod: Readonly<Record<string, unknown>>;
  readonly remoteBridgeMod: Readonly<Record<string, unknown>>;
} {
  const loadCjs = (
    source: string,
    extra: Readonly<Record<string, unknown>>
  ): Readonly<Record<string, unknown>> => {
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
    });
    const modExports: Record<string, unknown> = {};
    const mod = { exports: modExports };
    const localRequire = (spec: string): unknown => {
      if (spec in extra) return extra[spec];
      if (spec === 'effect' || spec.startsWith('effect/')) return nodeRequire(spec);
      return nodeRequire(spec);
    };
    const fn = new Function('require', 'module', 'exports', outputText);
    fn(localRequire, mod, modExports);
    return isPlainRecord(mod.exports) ? mod.exports : {};
  };
  const runtimeMod = loadCjs(NEXTJS_RUNTIME_TEMPLATES['runtime.ts'], {});
  const remoteBridgeMod = loadCjs(NEXTJS_RUNTIME_TEMPLATES['remote-bridge.ts'], {
    './runtime': runtimeMod,
  });
  return { runtimeMod, remoteBridgeMod };
}

const NEXT_TEMPLATE_MODULES = loadNextRuntimeTemplates();

function validateDomainAttachment(spec: unknown, file: unknown, existingCount: number): unknown {
  return getFn(NEXT_TEMPLATE_MODULES.runtimeMod, 'validateDomainAttachment')(
    spec,
    file,
    existingCount
  );
}

async function handleDomainAttachmentUpload(
  req: Request,
  options: Readonly<Record<string, unknown>>
): Promise<{ readonly status: number; readonly body: unknown }> {
  const res = await getFn(NEXT_TEMPLATE_MODULES.runtimeMod, 'handleDomainAttachmentUpload')(
    req,
    options
  );
  if (!isPlainRecord(res) || typeof res.status !== 'number') {
    throw new Error('Expected attachment upload result with numeric status');
  }
  return { status: res.status, body: res.body };
}

function makeAttachmentTestRuntime(
  runtimeMod: Readonly<Record<string, unknown>>,
  opts: {
    readonly uploadAttachment: (input: unknown) => Promise<unknown>;
    readonly getSession?: () => Promise<unknown>;
  }
): unknown {
  const repositoryLayer = getFn(
    runtimeMod,
    'makePromiseDomainRepositoryLayer'
  )({
    executeQuery: async () => [],
    executeCommand: async () => ({}),
    uploadAttachment: opts.uploadAttachment,
  });
  const authLayer = opts.getSession
    ? getFn(
        runtimeMod,
        'makeDomainAuthLayer'
      )({
        getSession: opts.getSession,
        isCustomResolver: true,
      })
    : runtimeMod.AnonymousDomainAuthLayer;
  const appLayer = getFn(
    runtimeMod,
    'makeDomainAppLayer'
  )({
    repositoryLayer,
    authLayer,
  });
  return getFn(runtimeMod, 'createDomainAppRuntime')(appLayer);
}

function stripTsNoCheck(content: string): string {
  return content.replace(/^\/\/ @ts-nocheck\r?\n/m, '');
}

function buildVirtualFileMap(
  pkgRoot: string,
  tag: string,
  files: ReadonlyArray<GeneratedFile>,
  extraAliases?: Readonly<Record<string, string>>
): { readonly virtualMap: Map<string, string>; readonly rootNames: string[] } {
  const virtualRoot = resolve(pkgRoot, `__virtual_att_${tag}__`);
  const stubPath = resolve(virtualRoot, 'ambient.d.ts');
  const virtualMap = new Map<string, string>([[stubPath, AMBIENT_ALL_FRAMEWORKS_DTS]]);
  const rootNames = [stubPath];
  for (const f of files) {
    const abs = resolve(virtualRoot, f.path);
    virtualMap.set(abs, stripTsNoCheck(f.content));
    if (f.path.endsWith('.ts') || f.path.endsWith('.tsx')) {
      rootNames.push(abs);
    }
  }
  if (extraAliases) {
    for (const [key, val] of Object.entries(extraAliases)) {
      virtualMap.set(resolve(virtualRoot, key), val);
    }
  }
  return { virtualMap, rootNames };
}

function typecheckTargetArtifacts(
  tag: string,
  files: ReadonlyArray<GeneratedFile>,
  options: {
    readonly extraCompilerOptions?: Partial<ts.CompilerOptions>;
    readonly libAlias?: boolean;
  } = {}
): ReadonlyArray<string> {
  const pkgRoot = resolve(import.meta.dirname, '..');
  const virtualRoot = resolve(pkgRoot, `__virtual_att_${tag}__`);
  const { virtualMap, rootNames } = buildVirtualFileMap(pkgRoot, tag, files);
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    strictNullChecks: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    noEmit: true,
    skipLibCheck: true,
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
    ...(options.libAlias ? { paths: { '$lib/*': [`${virtualRoot}/src/lib/*`] } } : {}),
    ...options.extraCompilerOptions,
  };
  const host = ts.createCompilerHost(compilerOptions);
  const origGet = host.getSourceFile.bind(host);
  const origExists = host.fileExists.bind(host);
  const origRead = host.readFile.bind(host);
  const origDirExists = host.directoryExists?.bind(host);

  const hasVirtualDir = (dirName: string): boolean => {
    const norm = resolve(dirName);
    const prefix = norm.endsWith('/') ? norm : `${norm}/`;
    for (const key of virtualMap.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  };

  host.getSourceFile = (fileName, lang, onErr) => {
    const v = virtualMap.get(resolve(fileName));
    return v !== undefined
      ? ts.createSourceFile(
          fileName,
          v,
          lang,
          undefined,
          fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : undefined
        )
      : origGet(fileName, lang, onErr);
  };
  host.fileExists = (fileName) => virtualMap.has(resolve(fileName)) || origExists(fileName);
  host.readFile = (fileName) => virtualMap.get(resolve(fileName)) ?? origRead(fileName);
  host.directoryExists = (dirName) => hasVirtualDir(dirName) || Boolean(origDirExists?.(dirName));

  const program = ts.createProgram(rootNames, compilerOptions, host);
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => !d.file || virtualMap.has(resolve(d.file.fileName)))
    .map((d) => {
      const pos =
        d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : undefined;
      const loc = d.file ? `${d.file.fileName}:${(pos?.line ?? 0) + 1}` : 'global';
      return `${loc}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    });
}

function createVirtualModuleLoader(
  filesByPath: ReadonlyMap<string, GeneratedFile>,
  options: {
    readonly mocks?: Readonly<Record<string, unknown>>;
    readonly aliasMap?: (specifier: string) => string | undefined;
    readonly preload?: Readonly<Record<string, Record<string, unknown>>>;
  } = {}
): (entryPath: string) => Record<string, unknown> {
  const cache = new Map<string, Record<string, unknown>>();
  if (options.preload) {
    for (const [k, v] of Object.entries(options.preload)) {
      cache.set(k, v);
    }
  }
  const load = (entryPath: string): Record<string, unknown> => {
    const cached = cache.get(entryPath);
    if (cached) return cached;
    const file = filesByPath.get(entryPath);
    if (!file) throw new Error(`Missing generated file: ${entryPath}`);
    const modExports: Record<string, unknown> = {};
    cache.set(entryPath, modExports);
    const transpiled = ts.transpileModule(stripTsNoCheck(file.content), {
      fileName: entryPath,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    });
    const entryDir = dirname(`/${entryPath}`);
    const localRequire = (spec: string): unknown => {
      if (options.mocks && spec in options.mocks) return options.mocks[spec];
      if (spec === 'effect' || spec.startsWith('effect/')) return nodeRequire(spec);
      const mapped = options.aliasMap?.(spec);
      const relResolved =
        mapped ??
        (spec.startsWith('./') || spec.startsWith('../')
          ? resolve(entryDir, spec).replace(/^\//, '')
          : undefined);
      if (relResolved) {
        const candidates = [relResolved, `${relResolved}.ts`, `${relResolved}.tsx`];
        for (const cand of candidates) {
          if (cache.has(cand) || filesByPath.has(cand)) return load(cand);
        }
      }
      throw new Error(`Unmocked import '${spec}' in '${entryPath}'`);
    };
    const mod = { exports: modExports };
    const fn = new Function('require', 'module', 'exports', transpiled.outputText);
    fn(localRequire, mod, modExports);
    cache.set(entryPath, mod.exports);
    return mod.exports;
  };
  return load;
}

function buildAttachmentTestDomain() {
  const Project = Entity('Project', {
    title: Schema.String.pipe(primary),
    cover: Schema.String.pipe(attachment({ accept: ['image/*'], maxFiles: 1, maxSizeMb: 2 })),
    legacyFile: Schema.String.pipe(attachment),
    legacyOptFile: Schema.optional(Schema.String).pipe(attachment),
    documents: attachments({ accept: ['application/pdf', 'image/*'], maxFiles: 3, maxSizeMb: 5 }),
    status: select(['Draft', 'Published']),
    ownerEmail: Schema.String,
  });

  const Staff = Entity('Staff', {
    email: Schema.String.pipe(primary),
    role: select(['Admin', 'Editor']),
    status: select(['Active', 'Disabled']),
  });

  const appAuth = Auth.identity({
    profile: Staff,
    emailField: 'email',
    roleField: 'role',
    providers: ['teable'],
  });

  const CanEditProject = Auth.authorize('CanEditProject', {
    identity: appAuth,
    target: Project,
    run: (ctx) =>
      Effect.gen(function* () {
        yield* ctx.forbidIf(ctx.actor.profile.status.eq('Disabled'), 'Disabled user cannot upload');
        yield* ctx.allowIf(ctx.actor.hasRole('Admin'));
        yield* ctx.requireRole(['Admin', 'Editor'], 'Editor or Admin role required');
      }),
  });

  const listProjects = Query.records('listProjects', {
    from: Project,
    auth: CanEditProject,
  });

  const projectCrud = Command.crud(Project, { auth: CanEditProject });
  const createProject = projectCrud.create;
  const updateProject = projectCrud.update;

  const ProjectId = id(Project);

  const attachReviewFiles = Command.custom('attachReviewFiles', {
    target: Project,
    auth: Auth.public(),
    input: Schema.Struct({
      id: ProjectId,
      reviewDocs: attachments({ accept: ['application/pdf'], maxFiles: 2, maxSizeMb: 3 }),
      legacyProof: Schema.optional(Schema.String).pipe(attachment),
    }),
    decide: Effect.fn('attachReviewFiles')(function* () {
      return yield* Effect.succeed({});
    }),
  });

  const BoardPage = Page('Projects', {
    route: '/projects',
    primaryEntity: Project,
    queries: { projects: listProjects },
    actions: { createProject, updateProject },
  });

  const model = Model('AttachmentTestApp', {
    auth: appAuth,
    entities: [Project, Staff],
    queries: [listProjects],
    commands: [createProject, updateProject, projectCrud.delete, attachReviewFiles],
    pages: [BoardPage],
  });

  const bindings: DomainBindings = {
    modelName: 'AttachmentTestApp',
    entities: {
      Project: {
        tableId: 'tblProject000000001',
        primaryFieldId: 'fldTitle00000000001',
        writeMode: 'open',
        fields: {
          title: 'fldTitle00000000001',
          cover: 'fldCover00000000001',
          legacyFile: 'fldLegacy0000000001',
          legacyOptFile: 'fldLegacyOpt0000001',
          documents: 'fldDocs000000000001',
          status: 'fldStatus0000000001',
          ownerEmail: 'fldOwner00000000001',
        },
        fieldMeta: {
          title: { type: 'singleLineText' },
          cover: { type: 'attachment' },
          legacyFile: { type: 'attachment' },
          legacyOptFile: { type: 'attachment' },
          documents: { type: 'attachment' },
          status: { type: 'singleSelect' },
          ownerEmail: { type: 'singleLineText' },
        },
        views: { Grid: 'viwProject000000001' },
      },
      Staff: {
        tableId: 'tblStaff00000000001',
        primaryFieldId: 'fldStaffEmail000001',
        writeMode: 'command-only',
        fields: {
          email: 'fldStaffEmail000001',
          role: 'fldStaffRole0000001',
          status: 'fldStaffStatus00001',
        },
        fieldMeta: {
          email: { type: 'singleLineText' },
          role: { type: 'singleSelect' },
          status: { type: 'singleSelect' },
        },
        views: { Grid: 'viwStaff00000000001' },
      },
    },
    queries: { listProjects: 'listProjects' },
    workflows: {},
    routines: {},
  };

  return { model, bindings, Project, listProjects, createProject };
}

function buildPublicAttachmentDomain() {
  const PublicAsset = Entity('PublicAsset', {
    title: Schema.String.pipe(primary),
    files: attachments({ accept: ['image/png'], maxFiles: 2, maxSizeMb: 1 }),
  });

  const createPublicAsset = Command.create('createPublicAsset', {
    target: PublicAsset,
    auth: Auth.public(),
  });

  const listPublicAssets = Query.records('listPublicAssets', {
    from: PublicAsset,
    auth: Auth.public(),
  });

  const model = Model('PublicAttachmentApp', {
    entities: [PublicAsset],
    queries: [listPublicAssets],
    commands: [createPublicAsset],
  });

  const bindings: DomainBindings = {
    modelName: 'PublicAttachmentApp',
    entities: {
      PublicAsset: {
        tableId: 'tblPublicAsset00001',
        primaryFieldId: 'fldPubTitle00000001',
        writeMode: 'open',
        fields: {
          title: 'fldPubTitle00000001',
          files: 'fldPubFiles00000001',
        },
        fieldMeta: {
          title: { type: 'singleLineText' },
          files: { type: 'attachment' },
        },
        views: { Grid: 'viwPublicAsset00001' },
      },
    },
    queries: { listPublicAssets: 'listPublicAssets' },
    workflows: {},
    routines: {},
  };

  return { ir: compileDomainSync(model), bindings };
}

function makeAttachmentMultipartRequest(fields: {
  readonly entity?: string;
  readonly field?: string;
  readonly recordId?: string;
  readonly existingCount?: string;
  readonly file?: File | null;
}): Request {
  const formData = new FormData();
  if (fields.entity !== undefined) formData.append('entity', fields.entity);
  if (fields.field !== undefined) formData.append('field', fields.field);
  if (fields.recordId !== undefined) formData.append('recordId', fields.recordId);
  if (fields.existingCount !== undefined) formData.append('existingCount', fields.existingCount);
  if (fields.file !== undefined && fields.file !== null) formData.append('file', fields.file);
  return new Request('http://localhost/api/domain/attachment/upload', {
    method: 'POST',
    body: formData,
  });
}

function makeJsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const DEFAULT_ADAPTER_MOCKS = {
  'next/server': {
    NextRequest: Request,
    NextResponse: {
      json: (body: unknown, init?: ResponseInit) => makeJsonResponse(init?.status ?? 200, body),
    },
  },
  'next/headers': {
    cookies: async () => ({ get: () => undefined }),
    headers: async () => ({ get: () => null }),
  },
  'next/navigation': { redirect: () => undefined },
  'next/cache': { revalidatePath: () => undefined, revalidateTag: () => undefined },
  react: { cache: <T>(fn: T) => fn },
  '@tanstack/react-router': {
    createFileRoute: () => (opts: Record<string, unknown>) => opts,
  },
  '@tanstack/react-start/server': {
    getCookie: () => undefined,
    getRequest: () => undefined,
    getRequestHeader: () => undefined,
  },
};

const TEST_BRIDGE_ITEM = {
  id: 'att_abc123def456',
  name: 'photo.png',
  path: 'table/photo.png',
  token: 'tok_abc123def456789',
  size: 4,
  mimetype: 'image/png',
  presignedUrl: 'https://cdn.example.com/photo.png',
};

describe('Strong-typed attachment domain & upload runtime', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete process.env.NEXT_PUBLIC_AUTH_PROVIDERS;
  });

  it('preserves backwards-compatible DSL annotations and compiles attachment metadata', () => {
    const { model } = buildAttachmentTestDomain();
    const ir = compileDomainSync(model);
    const project = ir.entities.find((e) => e.name === 'Project')!;

    const coverField = project.fields.find((f) => f.logicalName === 'cover')!;
    const legacyField = project.fields.find((f) => f.logicalName === 'legacyFile')!;
    const legacyOptField = project.fields.find((f) => f.logicalName === 'legacyOptFile')!;
    const docsField = project.fields.find((f) => f.logicalName === 'documents')!;

    expect(coverField.type).toBe('attachment');
    expect(coverField.attachment).toEqual({
      accept: ['image/*'],
      maxFiles: 1,
      maxSizeMb: 2,
    });
    expect(legacyField.type).toBe('attachment');
    expect(legacyField.optional).toBe(false);
    expect(legacyField.attachment).toBeUndefined();
    expect(legacyOptField.type).toBe('attachment');
    expect(legacyOptField.optional).toBe(true);
    expect(legacyOptField.attachment).toBeUndefined();
    expect(docsField.type).toBe('attachment');
    expect(docsField.optional).toBe(true);
    expect(docsField.attachment).toEqual({
      accept: ['application/pdf', 'image/*'],
      maxFiles: 3,
      maxSizeMb: 5,
    });

    const StandaloneEntity = Entity('StandaloneDoc', {
      title: Schema.String.pipe(primary),
      files: TeableCore.attachments({ accept: ['application/pdf'], maxFiles: 4, maxSizeMb: 10 }),
      badge: Schema.String.pipe(TeableCore.attachment({ accept: ['image/png'] })),
      rawLegacy: Schema.String.pipe(TeableCore.attachment),
    });
    const compiledFields = compileEntityFieldsFromSchema(
      StandaloneEntity.fields,
      new Map(),
      StandaloneEntity.name
    ).fields;
    expect(compiledFields.find((f) => f.logicalName === 'files')?.attachment).toEqual({
      accept: ['application/pdf'],
      maxFiles: 4,
      maxSizeMb: 10,
    });
    expect(compiledFields.find((f) => f.logicalName === 'badge')?.attachment).toEqual({
      accept: ['image/png'],
    });
    const rawLegacyCompiled = compiledFields.find((f) => f.logicalName === 'rawLegacy')!;
    expect(rawLegacyCompiled.type).toBe('attachment');
    expect(rawLegacyCompiled.attachment).toBeUndefined();
  });

  it('rejects invalid attachment constraints with INVALID_ATTACHMENT_SPEC diagnostics', () => {
    const BadSpecEntity = Entity('BadAttachmentSpec', {
      title: Schema.String.pipe(primary),
      zeroFiles: attachments({ maxFiles: 0 }),
      floatFiles: attachments({ maxFiles: 1.5 }),
      negativeSize: Schema.String.pipe(attachment({ maxSizeMb: -2 })),
      zeroSize: attachments({ maxSizeMb: 0 }),
    });
    const badModel = Model('BadSpecModel', {
      entities: [BadSpecEntity],
    });

    const exit = Effect.runSyncExit(compileDomain(badModel));
    expect(Exit.isFailure(exit)).toBe(true);

    let capturedError: DomainCompileError | undefined;
    try {
      compileDomainSync(badModel);
    } catch (err) {
      if (err instanceof DomainCompileError) capturedError = err;
    }
    expect(capturedError).toBeInstanceOf(DomainCompileError);
    const diags = capturedError!.diagnostics.filter((d) => d.code === 'INVALID_ATTACHMENT_SPEC');
    expect(diags.length).toBe(4);
  });

  it('emits DomainAttachmentItem / DomainAttachmentInput types instead of unknown across entities, queries, and commands', () => {
    const { model, bindings } = buildAttachmentTestDomain();
    const ir = compileDomainSync(model);
    const files = generateTargetArtifacts('nextjs', ir, { bindings });
    const typesTs = files.find((f) => f.path === 'lib/domain/types.ts')!.content;
    const metaTs = files.find((f) => f.path === 'lib/domain/meta.ts')!.content;

    expect(typesTs).toContain('export const DomainAttachmentItemSchema = Schema.Struct({');
    expect(typesTs).toContain('presignedUrl: Schema.optional(Schema.String),');
    expect(typesTs).toContain('smThumbnailUrl: Schema.optional(Schema.String),');
    expect(typesTs).toContain('export const DomainAttachmentInputSchema = Schema.Struct({');

    expect(typesTs).toContain('cover: Schema.Array(DomainAttachmentItemSchema),');
    expect(typesTs).toContain(
      'documents: Schema.optional(Schema.Array(DomainAttachmentItemSchema)),'
    );
    expect(typesTs).toContain(
      'legacyOptFile: Schema.optional(Schema.Array(DomainAttachmentItemSchema)),'
    );
    expect(typesTs).not.toMatch(
      /\b(cover|documents|legacyFile|legacyOptFile):\s*Schema\.(?:Unknown|optional\(Schema\.Unknown\))/
    );

    expect(typesTs).toContain(
      'cover: Schema.Array(Schema.Union([DomainAttachmentInputSchema, DomainAttachmentItemSchema])),'
    );
    expect(typesTs).toContain(
      'documents: Schema.optional(Schema.Array(Schema.Union([DomainAttachmentInputSchema, DomainAttachmentItemSchema]))),'
    );
    expect(typesTs).toContain('export const UpdateProjectInputSchema = Schema.Struct({');
    expect(typesTs).toContain(
      'cover: Schema.optional(Schema.Array(Schema.Union([DomainAttachmentInputSchema, DomainAttachmentItemSchema]))),'
    );
    expect(typesTs).toContain(
      'reviewDocs: Schema.optional(Schema.Array(Schema.Union([DomainAttachmentInputSchema, DomainAttachmentItemSchema]))),'
    );
    expect(typesTs).toContain(
      'legacyProof: Schema.optional(Schema.Array(Schema.Union([DomainAttachmentInputSchema, DomainAttachmentItemSchema]))),'
    );

    expect(metaTs).toContain('"maxFiles": 3');
    expect(metaTs).toContain('"maxSizeMb": 5');
    expect(metaTs).toContain('"application/pdf"');
    expect(metaTs).toContain('"image/*"');

    // Always emits attachment schemas even if no entity has attachment fields
    const PlainEntity = Entity('PlainNote', { title: Schema.String.pipe(primary) });
    const plainIr = compileDomainSync(Model('PlainApp', { entities: [PlainEntity] }));
    const plainTypes = generateTargetArtifacts('tanstack', plainIr).find(
      (f) => f.path === 'src/domain/types.ts'
    )!.content;
    expect(plainTypes).toContain('export const DomainAttachmentItemSchema = Schema.Struct({');
    expect(plainTypes).toContain('export const DomainAttachmentInputSchema = Schema.Struct({');
  });

  it('validates accept patterns, MIME parameters, maxSizeMb, and maxFiles in validateDomainAttachment', () => {
    const spec = { accept: ['image/*', '.pdf'], maxFiles: 2, maxSizeMb: 1 };

    expect(
      validateDomainAttachment(
        spec,
        { name: 'avatar.png', contentType: 'image/png; charset=binary', size: 128 },
        0
      )
    ).toEqual({ ok: true });

    expect(
      validateDomainAttachment(
        spec,
        { name: 'contract.PDF', contentType: 'application/octet-stream', size: 1024 },
        1
      )
    ).toEqual({ ok: true });

    expect(
      validateDomainAttachment(
        spec,
        { name: 'script.sh', contentType: 'text/x-shellscript', size: 64 },
        0
      )
    ).toMatchObject({ ok: false, status: 415, _tag: 'UnsupportedMediaType' });

    expect(
      validateDomainAttachment(
        spec,
        { name: 'huge.png', contentType: 'image/png', size: 2 * 1024 * 1024 },
        0
      )
    ).toMatchObject({ ok: false, status: 413, _tag: 'PayloadTooLarge' });

    expect(
      validateDomainAttachment(spec, { name: 'third.png', contentType: 'image/png', size: 64 }, 2)
    ).toMatchObject({ ok: false, status: 400, _tag: 'ValidationError' });
  });

  it('enforces AuthN (401), AuthZ (403) before bridge upload, and validates constraints in handleDomainAttachmentUpload', async () => {
    const { model, bindings } = buildAttachmentTestDomain();
    const ir = compileDomainSync(model);
    const nextDomainFiles = generateTargetArtifacts('nextjs', ir, { bindings });
    const metaMod = createVirtualModuleLoader(
      new Map(nextDomainFiles.map((f) => [f.path, f] as const))
    )('lib/domain/meta.ts');
    const authMod = createVirtualModuleLoader(
      new Map(nextDomainFiles.map((f) => [f.path, f] as const)),
      { mocks: DEFAULT_ADAPTER_MOCKS }
    )('lib/domain/auth.ts');

    const uploadSpy = vi.fn(async () => TEST_BRIDGE_ITEM);
    const makeRuntime = (
      session: {
        readonly userId: string;
        readonly roles: ReadonlyArray<string>;
        readonly profile?: Readonly<Record<string, unknown>>;
      } | null
    ): unknown =>
      makeAttachmentTestRuntime(NEXT_TEMPLATE_MODULES.runtimeMod, {
        uploadAttachment: uploadSpy,
        getSession: async () => session,
      });

    const commonOpts = {
      entityMeta: metaMod.DOMAIN_META,
      bindings: bindings.entities,
      commandGuards: authMod.DOMAIN_COMMAND_AUTH_GUARDS,
      commandsMeta: metaMod.DOMAIN_COMMAND_META,
      hasAuth: true,
      publicCommands: ['attachReviewFiles'],
    };

    // 401 when unauthenticated
    const unauthRes = await handleDomainAttachmentUpload(
      makeAttachmentMultipartRequest({
        entity: 'Project',
        field: 'documents',
        file: new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' }),
      }),
      { ...commonOpts, runtime: makeRuntime(null) }
    );
    expect(unauthRes.status).toBe(401);
    expect(uploadSpy).not.toHaveBeenCalled();

    // 403 when disabled profile triggers Effect forbidIf policy rule BEFORE validation/upload
    const disabledRes = await handleDomainAttachmentUpload(
      makeAttachmentMultipartRequest({
        entity: 'Project',
        field: 'documents',
        file: new File([new Uint8Array([1, 2, 3])], 'bad.exe', {
          type: 'application/x-msdownload',
        }),
      }),
      {
        ...commonOpts,
        runtime: makeRuntime({
          userId: 'usr1',
          roles: ['Admin'],
          profile: { status: 'Disabled' },
        }),
      }
    );
    expect(disabledRes.status).toBe(403);
    expect(uploadSpy).not.toHaveBeenCalled();

    // 403 when lacking role
    const viewerRes = await handleDomainAttachmentUpload(
      makeAttachmentMultipartRequest({
        entity: 'Project',
        field: 'documents',
        file: new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' }),
      }),
      {
        ...commonOpts,
        runtime: makeRuntime({
          userId: 'usr2',
          roles: ['Viewer'],
          profile: { status: 'Active' },
        }),
      }
    );
    expect(viewerRes.status).toBe(403);
    expect(uploadSpy).not.toHaveBeenCalled();

    const editorRuntime = makeRuntime({
      userId: 'usr3',
      roles: ['Editor'],
      profile: { status: 'Active' },
    });

    // 415 UnsupportedMediaType
    const res415 = await handleDomainAttachmentUpload(
      makeAttachmentMultipartRequest({
        entity: 'Project',
        field: 'cover',
        file: new File([new Uint8Array([1, 2, 3])], 'notes.txt', { type: 'text/plain' }),
      }),
      { ...commonOpts, runtime: editorRuntime }
    );
    expect(res415.status).toBe(415);
    expect(uploadSpy).not.toHaveBeenCalled();

    // 413 PayloadTooLarge (> 2 MB)
    const oversize = new Uint8Array(2 * 1024 * 1024 + 16);
    const res413 = await handleDomainAttachmentUpload(
      makeAttachmentMultipartRequest({
        entity: 'Project',
        field: 'cover',
        file: new File([oversize], 'banner.png', { type: 'image/png' }),
      }),
      { ...commonOpts, runtime: editorRuntime }
    );
    expect(res413.status).toBe(413);
    expect(uploadSpy).not.toHaveBeenCalled();

    // 400 maxFiles exceeded
    const res400MaxFiles = await handleDomainAttachmentUpload(
      makeAttachmentMultipartRequest({
        entity: 'Project',
        field: 'documents',
        existingCount: '3',
        file: new File([new Uint8Array([1, 2, 3])], 'doc4.pdf', { type: 'application/pdf' }),
      }),
      { ...commonOpts, runtime: editorRuntime }
    );
    expect(res400MaxFiles.status).toBe(400);
    expect(uploadSpy).not.toHaveBeenCalled();

    // 400 unknown field
    const res400Unknown = await handleDomainAttachmentUpload(
      makeAttachmentMultipartRequest({
        entity: 'Project',
        field: 'notAField',
        file: new File([new Uint8Array([1, 2, 3])], 'doc.pdf', { type: 'application/pdf' }),
      }),
      { ...commonOpts, runtime: editorRuntime }
    );
    expect(res400Unknown.status).toBe(400);

    // 200 valid upload calls bridge.uploadAttachment with mapped fieldId and recordId
    const res200 = await handleDomainAttachmentUpload(
      makeAttachmentMultipartRequest({
        entity: 'Project',
        field: 'documents',
        recordId: 'recProject00000001',
        existingCount: '1',
        file: new File([new Uint8Array([10, 20, 30, 40])], 'photo.png', { type: 'image/png' }),
      }),
      { ...commonOpts, runtime: editorRuntime }
    );
    expect(res200).toEqual({
      status: 200,
      body: { ok: true, attachment: TEST_BRIDGE_ITEM },
    });
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(uploadSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tableId: 'tblProject000000001',
        fieldId: 'fldDocs000000000001',
        recordId: 'recProject00000001',
        name: 'photo.png',
        contentType: 'image/png',
      })
    );
  });

  it('implements real 3-step signed upload and record upload in remote-bridge.ts', async () => {
    const fetchCalls: Array<{
      readonly url: string;
      readonly method: string;
      readonly body: unknown;
    }> = [];
    const mockFetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      fetchCalls.push({ url, method, body: init?.body });

      if (url.endsWith('/api/attachments/signature')) {
        return makeJsonResponse(201, {
          url: '/api/attachments/read/put/tok_signed_1234567890',
          uploadMethod: 'PUT',
          token: 'tok_signed_1234567890',
          requestHeaders: { 'Content-Type': 'image/png', 'X-Upload-Token': 'sig-hdr' },
        });
      }
      if (url === 'https://teable.test/api/attachments/read/put/tok_signed_1234567890') {
        return new Response(null, { status: 200 });
      }
      if (url.includes('/api/attachments/notify/tok_signed_1234567890?filename=')) {
        return makeJsonResponse(201, {
          token: 'tok_signed_1234567890',
          size: 5,
          url: '/api/attachments/read/tok_signed_1234567890',
          path: 'table/tok_signed_1234567890.png',
          mimetype: 'image/png',
          width: 320,
          height: 240,
          presignedUrl: 'https://cdn.teable.test/tok_signed_1234567890.png',
        });
      }
      if (url.endsWith('/api/table/tblProj1/record/recProj1/fldDocs1/uploadAttachment')) {
        expect(init?.body).toBeInstanceOf(FormData);
        return makeJsonResponse(201, {
          id: 'recProj1',
          fields: {
            fldDocs1: [
              {
                id: 'att_record_item',
                name: 'spec.pdf',
                path: 'table/spec.pdf',
                token: 'tok_record_999',
                size: 4,
                mimetype: 'application/pdf',
                presignedUrl: 'https://cdn.teable.test/spec.pdf',
              },
            ],
          },
        });
      }
      return makeJsonResponse(404, { message: `Unexpected ${url}` });
    };
    const mockFetchSpy = vi.fn(mockFetchImpl);
    const mockFetch: typeof fetch = (input, init) => mockFetchSpy(input, init);

    const bridge = getFn(
      NEXT_TEMPLATE_MODULES.remoteBridgeMod,
      'createTeableRemoteBridge'
    )({
      endpoint: 'https://teable.test',
      token: 'teable_pat_secret',
      baseId: 'bseTest00000000001',
      fetch: mockFetch,
      entities: {
        Project: {
          tableId: 'tblProj1',
          fields: { documents: 'fldDocs1' },
        },
      },
      queryDefinitions: {},
      queryEntities: {},
      commands: {},
    });
    if (!isPlainRecord(bridge) || typeof bridge.uploadAttachment !== 'function') {
      throw new Error('Expected createTeableRemoteBridge().uploadAttachment');
    }
    const uploadFn = bridge.uploadAttachment;
    const uploadAttachment = (input: Record<string, unknown>): Promise<unknown> =>
      Promise.resolve(Reflect.apply(uploadFn, bridge, [input]));

    // 1. Pre-record 3-step upload (no recordId)
    const signedItem = await uploadAttachment({
      tableId: 'tblProj1',
      fieldId: 'fldDocs1',
      name: 'hero avatar.png',
      contentType: 'image/png',
      bytes: new Uint8Array([1, 2, 3, 4, 5]),
    });
    expect(signedItem).toEqual({
      id: 'att_tok_signed_1',
      name: 'hero avatar.png',
      path: 'table/tok_signed_1234567890.png',
      token: 'tok_signed_1234567890',
      size: 5,
      mimetype: 'image/png',
      presignedUrl: 'https://cdn.teable.test/tok_signed_1234567890.png',
      width: 320,
      height: 240,
    });
    expect(fetchCalls.map((c) => c.method)).toEqual(['POST', 'PUT', 'POST']);
    expect(JSON.parse(String(fetchCalls[0]!.body))).toEqual({
      contentType: 'image/png',
      contentLength: 5,
      type: 1,
      baseId: 'bseTest00000000001',
    });
    expect(fetchCalls[2]!.url).toBe(
      'https://teable.test/api/attachments/notify/tok_signed_1234567890?filename=hero%20avatar.png'
    );

    // 2. Record-scoped uploadAttachment
    const recItem = await uploadAttachment({
      tableId: 'tblProj1',
      fieldId: 'fldDocs1',
      recordId: 'recProj1',
      name: 'spec.pdf',
      contentType: 'application/pdf',
      bytes: new Uint8Array([9, 8, 7, 6]),
    });
    expect(recItem).toEqual({
      id: 'att_record_item',
      name: 'spec.pdf',
      path: 'table/spec.pdf',
      token: 'tok_record_999',
      size: 4,
      mimetype: 'application/pdf',
      presignedUrl: 'https://cdn.teable.test/spec.pdf',
    });
  });

  it('passes strict & non-strict TypeScript across nextjs and tanstack with attachments & consumer UI', () => {
    const { model, bindings } = buildAttachmentTestDomain();
    const ir = compileDomainSync(model);

    // Next.js strict + non-strict check (including UI table/field components & client upload helper)
    const nextFiles = generateTargetArtifacts('nextjs', ir, { bindings, includePageStubs: true });
    const nextConsumer: GeneratedFile = {
      path: 'attachment-consumer.tsx',
      content: [
        "'use client';",
        "import { uploadDomainAttachment, useDomainAction } from './lib/domain/client';",
        "import { createProjectAction } from './lib/domain/actions';",
        "import { uploadDomainAttachment as uploadViaReact } from './lib/domain/react';",
        "import { DomainCommandForm, DomainEntityTable, DomainFieldValue } from './lib/domain/ui';",
        "import type { DomainAttachmentInput, DomainAttachmentItem, ProjectRecord } from './lib/domain/types';",
        'export async function uploadAndCreate(file: File, row: ProjectRecord) {',
        "  const uploaded: DomainAttachmentItem = await uploadDomainAttachment({ entity: 'Project', field: 'documents', file });",
        "  const uploaded2: DomainAttachmentItem = await uploadViaReact({ entity: 'Project', field: 'cover', file });",
        '  const inputItem: DomainAttachmentInput = { name: uploaded.name, token: uploaded.token };',
        '  const res = await createProjectAction({',
        '    title: row.title,',
        '    cover: [uploaded2],',
        '    legacyFile: [inputItem],',
        '    documents: [uploaded, inputItem],',
        "    status: 'Draft',",
        "    ownerEmail: 'a@b.com',",
        '  });',
        '  return res;',
        '}',
        'export function AttachmentView({ rows }: { readonly rows: ReadonlyArray<ProjectRecord> }) {',
        '  const act = useDomainAction(createProjectAction);',
        '  void act.isPending;',
        '  return (',
        '    <>',
        '      <DomainEntityTable',
        '        entity="Project"',
        '        rows={rows}',
        '        renderRowActions={(r) => <DomainFieldValue entity="Project" field="documents" row={r} />}',
        '      />',
        '      <DomainCommandForm command="createProject" />',
        '    </>',
        '  );',
        '}',
      ].join('\n'),
    };
    expect(typecheckTargetArtifacts('nextjs-att', [...nextFiles, nextConsumer])).toEqual([]);
    expect(
      typecheckTargetArtifacts('nextjs-att-nonstrict', [...nextFiles, nextConsumer], {
        extraCompilerOptions: { strict: false, strictNullChecks: false },
      })
    ).toEqual([]);

    // TanStack strict check
    const tanFiles = generateTargetArtifacts('tanstack', ir, { bindings, includePageStubs: true });
    const tanConsumer: GeneratedFile = {
      path: 'attachment-tan-consumer.tsx',
      content: [
        "import { uploadDomainAttachment } from './src/domain/react';",
        "import type { DomainAttachmentItem, ProjectRecord } from './src/domain/types';",
        'export async function runTanUpload(file: File, row: ProjectRecord): Promise<DomainAttachmentItem> {',
        '  void row.cover[0]?.presignedUrl;',
        "  return uploadDomainAttachment({ entity: 'Project', field: 'documents', file, existingCount: row.documents?.length ?? 0 });",
        '}',
      ].join('\n'),
    };
    expect(typecheckTargetArtifacts('tanstack-att', [...tanFiles, tanConsumer])).toEqual([]);

    // Entity-only IR (0 commands, 0 queries) still exposes upload route with zero unused locals/params
    const EntityOnly = Entity('MediaOnly', {
      title: Schema.String.pipe(primary),
      media: attachments({ accept: ['image/*'], maxFiles: 2, maxSizeMb: 2 }),
    });
    const entityOnlyIr: CompiledDomainIR = compileDomainSync(
      Model('MediaOnlyApp', { entities: [EntityOnly] })
    );
    const entityOnlyBindings: DomainBindings = {
      modelName: 'MediaOnlyApp',
      entities: {
        MediaOnly: {
          tableId: 'tblMedia00000000001',
          primaryFieldId: 'fldMediaTitle000001',
          writeMode: 'open',
          fields: { title: 'fldMediaTitle000001', media: 'fldMedia00000000001' },
          fieldMeta: { title: { type: 'singleLineText' }, media: { type: 'attachment' } },
          views: { Grid: 'viwMedia00000000001' },
        },
      },
      queries: {},
      workflows: {},
      routines: {},
    };
    expect(
      typecheckTargetArtifacts(
        'nextjs-entity-only',
        generateTargetArtifacts('nextjs', entityOnlyIr, { bindings: entityOnlyBindings })
      )
    ).toEqual([]);
    expect(
      typecheckTargetArtifacts(
        'tanstack-entity-only',
        generateTargetArtifacts('tanstack', entityOnlyIr, { bindings: entityOnlyBindings })
      )
    ).toEqual([]);
  }, 30_000);

  it('executes POST /api/domain/attachment/upload across nextjs and tanstack route handlers', async () => {
    const { ir, bindings } = buildPublicAttachmentDomain();
    const uploadSpy = vi.fn(async () => TEST_BRIDGE_ITEM);

    const makeRuntimeLivePreload = (
      loader: (path: string) => Record<string, unknown>,
      coreRuntimePath: string
    ): { readonly domainRuntime: unknown } => {
      const coreRt = loader(coreRuntimePath);
      return {
        domainRuntime: makeAttachmentTestRuntime(coreRt, { uploadAttachment: uploadSpy }),
      };
    };

    const expectPostFn = (
      mod: unknown,
      pathLabel: string
    ): ((...args: unknown[]) => Promise<Response>) => {
      if (!isPlainRecord(mod) || typeof mod.POST !== 'function') {
        throw new Error(`Expected POST handler on ${pathLabel}`);
      }
      const postFn = mod.POST;
      return async (...args: unknown[]) => {
        const res = await Promise.resolve(Reflect.apply(postFn, mod, args));
        if (!(res instanceof Response)) {
          throw new Error(`Expected Response from ${pathLabel}.POST`);
        }
        return res;
      };
    };

    // 1. Next.js route POST /api/domain/attachment/upload
    const nextMap = new Map(
      generateTargetArtifacts('nextjs', ir, { bindings }).map((f) => [f.path, f] as const)
    );
    const nextPreload: Record<string, Record<string, unknown>> = {};
    const loadNext = createVirtualModuleLoader(nextMap, {
      mocks: DEFAULT_ADAPTER_MOCKS,
      preload: nextPreload,
    });
    nextPreload['lib/domain/runtime-live.ts'] = makeRuntimeLivePreload(
      loadNext,
      'lib/domain/_core/runtime.ts'
    );
    const loadNextWithLive = createVirtualModuleLoader(nextMap, {
      mocks: DEFAULT_ADAPTER_MOCKS,
      preload: nextPreload,
    });
    const nextPost = expectPostFn(loadNextWithLive('app/api/domain/[...op]/route.ts'), 'nextRoute');
    const nextOkRes = await nextPost(
      makeAttachmentMultipartRequest({
        entity: 'PublicAsset',
        field: 'files',
        file: new File([new Uint8Array([1, 2, 3, 4])], 'badge.png', { type: 'image/png' }),
      }),
      { params: Promise.resolve({ op: ['attachment', 'upload'] }) }
    );
    expect(nextOkRes.status).toBe(200);
    expect(await nextOkRes.json()).toEqual({ ok: true, attachment: TEST_BRIDGE_ITEM });

    const nextBadRes = await nextPost(
      makeAttachmentMultipartRequest({
        entity: 'PublicAsset',
        field: 'files',
        file: new File([new Uint8Array([1, 2])], 'wrong.jpg', { type: 'image/jpeg' }),
      }),
      { params: Promise.resolve({ op: ['attachment', 'upload'] }) }
    );
    expect(nextBadRes.status).toBe(415);

    // 2. TanStack Start route POST /api/domain/attachment/upload
    const tanMap = new Map(
      generateTargetArtifacts('tanstack', ir, { bindings }).map((f) => [f.path, f] as const)
    );
    const tanPreload: Record<string, Record<string, unknown>> = {};
    const loadTan = createVirtualModuleLoader(tanMap, {
      mocks: DEFAULT_ADAPTER_MOCKS,
      preload: tanPreload,
    });
    tanPreload['src/domain/runtime-live.ts'] = makeRuntimeLivePreload(
      loadTan,
      'src/domain/_core/runtime.ts'
    );
    const loadTanWithLive = createVirtualModuleLoader(tanMap, {
      mocks: DEFAULT_ADAPTER_MOCKS,
      preload: tanPreload,
    });
    const tanRouteMod = loadTanWithLive('src/routes/api/domain/$.ts');
    const tanRouteObj = isPlainRecord(tanRouteMod.Route) ? tanRouteMod.Route : undefined;
    const tanServer =
      tanRouteObj && isPlainRecord(tanRouteObj.server) ? tanRouteObj.server : undefined;
    const tanHandlers =
      tanServer && isPlainRecord(tanServer.handlers) ? tanServer.handlers : undefined;
    const tanPost = expectPostFn(tanHandlers, 'tanRoute');
    const tanOkRes = await tanPost({
      request: makeAttachmentMultipartRequest({
        entity: 'PublicAsset',
        field: 'files',
        file: new File([new Uint8Array([1, 2, 3, 4])], 'tan.png', { type: 'image/png' }),
      }),
      params: { _splat: 'attachment/upload' },
    });
    expect(tanOkRes.status).toBe(200);
    expect(await tanOkRes.json()).toEqual({ ok: true, attachment: TEST_BRIDGE_ITEM });
    expect(uploadSpy).toHaveBeenCalledTimes(2);
  });
});
