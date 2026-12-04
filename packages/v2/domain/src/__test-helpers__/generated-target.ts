import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import { AMBIENT_ALL_FRAMEWORKS_DTS } from './ambient-framework-shims';
import * as TeableDomainModule from '../index';
import type { GeneratedFile } from '../index';
const nodeRequire = createRequire(import.meta.url);
const PKG_ROOT = resolve(import.meta.dirname, '../..');
const cachedCompilerSfs = new Map<string, ts.SourceFile>();

const TS_NOCHECK_PREFIX = '// @ts-' + 'nocheck';

export function getExportFn(
  obj: Readonly<Record<string, unknown>>,
  name: string
): (...args: unknown[]) => unknown {
  const val = obj[name];
  if (typeof val !== 'function') {
    throw new Error(`Expected exported function '${name}'`);
  }
  return (...args: unknown[]) => Reflect.apply(val, obj, args);
}

export function loadGeneratedNextFiles(
  files: ReadonlyArray<GeneratedFile>,
  overrides: Readonly<Record<string, string>>,
  domainExports: Readonly<Record<string, unknown>>
): (filePath: string) => Record<string, unknown> {
  const cache = new Map<string, Record<string, unknown>>();
  const loadGen = (filePath: string): Record<string, unknown> => {
    const hit = cache.get(filePath);
    if (hit) return hit;
    const raw = overrides[filePath] ?? files.find((f) => f.path === filePath)?.content;
    if (!raw) throw new Error(`Missing generated file: ${filePath}`);
    const transpiled = ts.transpileModule(
      raw
        .split('\n')
        .filter((l) => !l.startsWith(TS_NOCHECK_PREFIX))
        .join('\n'),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          esModuleInterop: true,
        },
      }
    ).outputText;
    const exportsObj: Record<string, unknown> = {};
    const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
    const resolveRel = (spec: string) => {
      if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined;
      const parts = `${dir}/${spec}`.split('/');
      const stack: string[] = [];
      for (const part of parts) {
        if (!part || part === '.') continue;
        if (part === '..') stack.pop();
        else stack.push(part);
      }
      return `${stack.join('/')}.ts`;
    };
    new Function('exports', 'module', 'require', transpiled)(
      exportsObj,
      { exports: exportsObj },
      (reqId: string) => {
        if (reqId === './domain-model') return domainExports;
        if (reqId === '@teable/v2-domain') return TeableDomainModule;
        if (reqId === 'effect' || reqId.startsWith('effect/')) return nodeRequire(reqId);
        if (reqId === 'next/headers') {
          return {
            cookies: async () => ({ get: () => undefined }),
            headers: async () => ({ get: () => null }),
          };
        }
        if (reqId === 'next/navigation') return { redirect: () => {} };
        if (reqId === 'next/server') {
          return { NextRequest: class {}, NextResponse: { json: () => ({}) } };
        }
        if (reqId === 'next/cache') {
          return { revalidateTag: () => {}, unstable_cache: (fn: unknown) => fn };
        }
        if (reqId === 'react') return { cache: (fn: unknown) => fn };
        const rel = resolveRel(reqId);
        if (rel) return loadGen(rel);
        throw new Error(`Unexpected import ${reqId} from ${filePath}`);
      }
    );
    cache.set(filePath, exportsObj);
    return exportsObj;
  };
  return loadGen;
}

export function typecheckVirtualTargetFiles(options: {
  readonly tag: string;
  readonly files: ReadonlyArray<GeneratedFile>;
  readonly prefix?: string;
}): ReadonlyArray<string> {
  const virtualRoot = resolve(PKG_ROOT, `.virtual-integ-ext-${options.tag}`);
  const virtualMap = new Map<string, string>();
  const rootNames: string[] = [];

  const ambientPath = resolve(virtualRoot, 'ambient-framework.d.ts');
  virtualMap.set(ambientPath, AMBIENT_ALL_FRAMEWORKS_DTS);
  rootNames.push(ambientPath);

  for (const file of options.files) {
    if (!file.path.endsWith('.ts') && !file.path.endsWith('.tsx') && !file.path.endsWith('.d.ts')) {
      continue;
    }
    if (options.prefix && !file.path.startsWith(options.prefix)) continue;
    const abs = resolve(virtualRoot, file.path);
    virtualMap.set(abs, file.content);
    rootNames.push(abs);
  }

  const tsOpts: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    noUnusedLocals: true,
    noUnusedParameters: true,
    noEmit: true,
    skipLibCheck: true,
    lib: ['lib.esnext.d.ts', 'lib.dom.d.ts'],
    types: ['node'],
    paths: {
      '@teable/v2-domain': [resolve(PKG_ROOT, 'src/index.ts')],
    },
  };

  const dirs = new Set<string>();
  for (const abs of virtualMap.keys()) {
    let cur = dirname(abs);
    while (cur && !dirs.has(cur)) {
      dirs.add(cur);
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  const host = ts.createCompilerHost(tsOpts, true);
  const origGet = host.getSourceFile.bind(host);
  const origExists = host.fileExists.bind(host);
  const origRead = host.readFile.bind(host);
  const origDirExists = host.directoryExists?.bind(host);

  host.getSourceFile = (fileName, lang, onErr) => {
    const resolvedName = resolve(fileName);
    const v = virtualMap.get(resolvedName);
    if (v !== undefined) {
      return ts.createSourceFile(
        fileName,
        v,
        lang,
        undefined,
        fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
      );
    }
    const cached = cachedCompilerSfs.get(resolvedName);
    if (cached !== undefined) return cached;
    const loaded = origGet(fileName, lang, onErr);
    if (loaded && resolvedName.includes('/node_modules/')) {
      cachedCompilerSfs.set(resolvedName, loaded);
    }
    return loaded;
  };
  host.fileExists = (fileName) => virtualMap.has(resolve(fileName)) || origExists(fileName);
  host.readFile = (fileName) => virtualMap.get(resolve(fileName)) ?? origRead(fileName);
  if (origDirExists) {
    host.directoryExists = (dirName) => dirs.has(resolve(dirName)) || origDirExists(dirName);
  }

  const prog = ts.createProgram(rootNames, tsOpts, host);
  return ts
    .getPreEmitDiagnostics(prog)
    .filter((diag) => !diag.file || virtualMap.has(resolve(diag.file.fileName)))
    .filter((diag) => !diag.file || !resolve(diag.file.fileName).endsWith('.d.ts'))
    .map((diag) => {
      const msg = ts.flattenDiagnosticMessageText(diag.messageText, '\n');
      if (!diag.file || diag.start === undefined) return msg;
      const { line, character } = diag.file.getLineAndCharacterOfPosition(diag.start);
      return `${diag.file.fileName}:${line + 1}:${character + 1} TS${diag.code}: ${msg}`;
    });
}
