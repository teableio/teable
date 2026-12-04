import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const nodeRequire = createRequire(import.meta.url);
const ts = nodeRequire('typescript');

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const templateDir = resolve(pkgRoot, 'runtime-templates/nextjs');
const sharedDir = resolve(pkgRoot, 'src/shared');
const outputPath = resolve(pkgRoot, 'src/generated/nextjs-runtime-templates.ts');

const SHARED_RUNTIME_ORDER = [
  'primitives.ts',
  'errors.ts',
  'authz-eval.ts',
  'email.ts',
  'workflow.ts',
];
const INTERNAL_SHARED_IMPORTS = new Set([
  './primitives',
  './errors',
  './email',
  '../../src/shared/email',
  '../../src/shared/workflow',
  './authz-eval',
  '../../src/shared/primitives',
  '../../src/shared/errors',
  '../../src/shared/authz-eval',
]);

function toOxfmtStringLiteral(value) {
  const json = JSON.stringify(value);
  if (value.includes("'")) {
    return json;
  }
  return `'${json.slice(1, -1).replaceAll('\\"', '"')}'`;
}

function isInternalSharedSpecifier(specifier) {
  return INTERNAL_SHARED_IMPORTS.has(specifier);
}

function hasExportModifier(statement) {
  return Boolean(statement.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword));
}

function collectTopLevelDeclaredNames(sf, statement, declared, collectSharedExports) {
  const isExported = hasExportModifier(statement);
  const recordValue = (nameNode, isFunctionDecl = false, isOverloadSig = false) => {
    if (!nameNode || !ts.isIdentifier(nameNode)) return;
    const name = nameNode.text;
    if (collectSharedExports && isExported) {
      declared.sharedExports.add(name);
    }
    const prev = declared.values.get(name);
    if (prev) {
      if (isFunctionDecl && prev.file === sf.fileName && prev.isFunctionDecl) {
        if (isOverloadSig && !prev.hasImpl) {
          return;
        }
        if (!isOverloadSig && !prev.hasImpl) {
          prev.hasImpl = true;
          return;
        }
      }
      throw new Error(
        `Duplicate top-level identifier '${name}' across '${prev.file}' and '${sf.fileName}' while composing runtime.ts`
      );
    }
    declared.values.set(name, {
      file: sf.fileName,
      isFunctionDecl,
      hasImpl: !isOverloadSig,
    });
  };

  const recordType = (nameNode) => {
    if (!nameNode || !ts.isIdentifier(nameNode)) return;
    const name = nameNode.text;
    if (collectSharedExports && isExported) {
      declared.sharedExports.add(name);
    }
    const prev = declared.types.get(name);
    if (prev) {
      throw new Error(
        `Duplicate top-level type '${name}' across '${prev}' and '${sf.fileName}' while composing runtime.ts`
      );
    }
    declared.types.set(name, sf.fileName);
  };

  if (ts.isVariableStatement(statement)) {
    for (const decl of statement.declarationList.declarations) {
      recordValue(decl.name);
    }
  } else if (ts.isFunctionDeclaration(statement)) {
    recordValue(statement.name, true, !statement.body);
  } else if (ts.isClassDeclaration(statement)) {
    recordValue(statement.name);
    recordType(statement.name);
  } else if (ts.isEnumDeclaration(statement)) {
    recordValue(statement.name);
    recordType(statement.name);
  } else if (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) {
    recordType(statement.name);
  }
}

function extractLeadingDocblock(source) {
  const match = source.match(/^(\/\*\*[\s\S]*?\*\/\s*)/);
  return match ? match[1].trimEnd() : '';
}

function processRuntimePart(filePath, source, opts) {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.ESNext, true);
  const cuts = [];

  if (opts.stripLeadingDocblock) {
    const leadingDoc = extractLeadingDocblock(source);
    if (leadingDoc) {
      cuts.push({ start: 0, end: leadingDoc.length, replacement: '' });
    }
  }

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      const specifier = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
      const start = stmt.getStart(sf);
      const end = stmt.getEnd();

      if (isInternalSharedSpecifier(specifier)) {
        cuts.push({ start, end, replacement: '' });
        continue;
      }

      if (specifier.startsWith('effect')) {
        const clause = stmt.importClause;
        if (clause && clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          const alias = clause.namedBindings.name.text;
          const isTypeOnly = Boolean(clause.isTypeOnly);
          const existing = opts.effectImports.get(specifier);
          if (existing) {
            if (existing.alias !== alias) {
              throw new Error(
                `Conflicting Effect namespace alias for '${specifier}': '${existing.alias}' vs '${alias}' in ${filePath}`
              );
            }
            if (!isTypeOnly) {
              existing.isTypeOnly = false;
            }
          } else {
            opts.effectImports.set(specifier, { specifier, alias, isTypeOnly });
          }
          cuts.push({ start, end, replacement: '' });
          continue;
        }
      }

      throw new Error(`Unsupported import in composed runtime module (${filePath}): ${specifier}`);
    }

    if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier) {
      const specifier = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
      if (!isInternalSharedSpecifier(specifier)) {
        throw new Error(
          `Unsupported re-export in composed runtime module (${filePath}): ${specifier}`
        );
      }
      const start = stmt.getStart(sf);
      const end = stmt.getEnd();
      const aliasedSpecs = [];
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          if (el.propertyName) {
            const prefix = stmt.isTypeOnly || el.isTypeOnly ? 'type ' : '';
            aliasedSpecs.push(`${prefix}${el.propertyName.text} as ${el.name.text}`);
          }
        }
      }
      const replacement = aliasedSpecs.length > 0 ? `export { ${aliasedSpecs.join(', ')} };` : '';
      cuts.push({ start, end, replacement });
      continue;
    }

    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      if (opts.collectSharedExports) {
        for (const el of stmt.exportClause.elements) {
          opts.declaredNames.sharedExports.add(el.name.text);
        }
        continue;
      }
      const start = stmt.getStart(sf);
      const end = stmt.getEnd();
      const keptSpecs = [];
      for (const el of stmt.exportClause.elements) {
        if (el.propertyName || !opts.declaredNames.sharedExports.has(el.name.text)) {
          const prefix = stmt.isTypeOnly || el.isTypeOnly ? 'type ' : '';
          keptSpecs.push(
            el.propertyName
              ? `${prefix}${el.propertyName.text} as ${el.name.text}`
              : `${prefix}${el.name.text}`
          );
        }
      }
      const replacement = keptSpecs.length > 0 ? `export { ${keptSpecs.join(', ')} };` : '';
      cuts.push({ start, end, replacement });
      continue;
    }

    collectTopLevelDeclaredNames(sf, stmt, opts.declaredNames, opts.collectSharedExports);
  }

  let body = source;
  for (const cut of cuts.sort((a, b) => b.start - a.start)) {
    body = `${body.slice(0, cut.start)}${cut.replacement}${body.slice(cut.end)}`;
  }

  return body
    .replace(/^\s+/, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

async function composeRuntimeTemplate(runtimeSource) {
  const effectImports = new Map();
  const declaredNames = { values: new Map(), types: new Map(), sharedExports: new Set() };
  const header = extractLeadingDocblock(runtimeSource);

  const bodies = [];
  for (const sharedFile of SHARED_RUNTIME_ORDER) {
    const absPath = resolve(sharedDir, sharedFile);
    const sharedSource = await readFile(absPath, 'utf8');
    bodies.push(
      processRuntimePart(`src/shared/${sharedFile}`, sharedSource, {
        effectImports,
        declaredNames,
        stripLeadingDocblock: false,
        collectSharedExports: true,
      })
    );
  }

  bodies.push(
    processRuntimePart('runtime-templates/nextjs/runtime.ts', runtimeSource, {
      effectImports,
      declaredNames,
      stripLeadingDocblock: true,
      collectSharedExports: false,
    })
  );

  const importLines = Array.from(effectImports.values())
    .sort((a, b) => a.specifier.localeCompare(b.specifier))
    .map((entry) =>
      entry.isTypeOnly
        ? `import type * as ${entry.alias} from '${entry.specifier}';`
        : `import * as ${entry.alias} from '${entry.specifier}';`
    );

  const sections = [header, importLines.join('\n'), ...bodies.filter(Boolean)];
  return `${sections.join('\n\n')}\n`;
}

async function collectTemplates() {
  const entries = await readdir(templateDir, { withFileTypes: true });
  const names = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
        !entry.name.endsWith('.d.ts')
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const out = {};
  for (const name of names) {
    const raw = await readFile(resolve(templateDir, name), 'utf8');
    out[name] = name === 'runtime.ts' ? await composeRuntimeTemplate(raw) : raw;
  }
  return out;
}

function renderSource(templates) {
  const entries = Object.entries(templates).map(
    ([name, content]) => `  '${name}':\n    ${toOxfmtStringLiteral(content)},`
  );
  return [
    '// Generated by scripts/embed-runtime-templates.mjs. Do not edit manually.',
    '',
    'export const NEXTJS_RUNTIME_TEMPLATES: Readonly<Record<string, string>> = {',
    ...entries,
    '};',
    '',
  ].join('\n');
}

async function main() {
  const check = process.argv.includes('--check');
  const templates = await collectTemplates();
  const source = renderSource(templates);

  let current;
  try {
    current = await readFile(outputPath, 'utf8');
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }

  if (check) {
    if (current !== source) {
      throw new Error(
        'Generated Next.js runtime templates are stale. Run `pnpm --filter @teable/v2-domain generate:runtime-templates`.'
      );
    }
    return;
  }

  if (current !== source) {
    await mkdir(dirname(outputPath), { recursive: true });
    const temporary = `${outputPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, source);
      await rename(temporary, outputPath);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
