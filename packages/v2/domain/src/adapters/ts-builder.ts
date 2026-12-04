export type TsModuleDirective = "'use client'" | "'use server'";

export type TsModuleBuilderOptions = {
  readonly directive?: TsModuleDirective;
  readonly headerComment?: string;
};

export type TsConstOptions = {
  readonly exported?: boolean;
  readonly typeAnnotation?: string;
  readonly asConst?: boolean;
};

export type TsTypeAliasOptions = {
  readonly exported?: boolean;
  readonly typeParams?: string;
};

export type TsFunctionSpec = {
  readonly name: string;
  readonly params?: string;
  readonly returnType?: string;
  readonly body: string | ReadonlyArray<string>;
  readonly exported?: boolean;
  readonly async?: boolean;
  readonly typeParams?: string;
};

type NamedImportBucket = {
  sideEffect: boolean;
  defaultName?: string;
  values: Set<string>;
  types: Set<string>;
  namespaces: Map<string, boolean>;
};

type ReExportBucket = {
  values: Set<string>;
  types: Set<string>;
};

function getSpecifierRank(specifier: string): number {
  if (specifier.startsWith('node:')) return 0;
  if (specifier.startsWith('../')) return 2;
  if (specifier.startsWith('./')) return 3;
  return 1;
}

function compareSpecifiers(a: string, b: string): number {
  const rankDiff = getSpecifierRank(a) - getSpecifierRank(b);
  if (rankDiff !== 0) return rankDiff;
  return a.localeCompare(b, 'en', { sensitivity: 'base' });
}

function toArray(names: ReadonlyArray<string> | string): ReadonlyArray<string> {
  return typeof names === 'string' ? [names] : names;
}

function formatNamedSpecifiers(
  keyword: 'import' | 'export',
  specifier: string,
  values: ReadonlyArray<string>,
  types: ReadonlyArray<string>
): string {
  const hasValues = values.length > 0;
  const prefix = hasValues ? keyword : `${keyword} type`;
  const parts = hasValues ? [...values, ...types.map((t) => `type ${t}`)] : [...types];
  const singleLine = `${prefix} { ${parts.join(', ')} } from '${specifier}';`;
  if (parts.length <= 3 && singleLine.length <= 100) {
    return singleLine;
  }
  return `${prefix} {\n${parts.map((p) => `  ${p},`).join('\n')}\n} from '${specifier}';`;
}

function formatImportBucket(specifier: string, bucket: NamedImportBucket): ReadonlyArray<string> {
  const lines: string[] = [];
  if (
    bucket.sideEffect &&
    !bucket.defaultName &&
    bucket.values.size === 0 &&
    bucket.types.size === 0 &&
    bucket.namespaces.size === 0
  ) {
    lines.push(`import '${specifier}';`);
    return lines;
  }
  if (bucket.sideEffect) {
    lines.push(`import '${specifier}';`);
  }
  if (bucket.defaultName) {
    lines.push(`import ${bucket.defaultName} from '${specifier}';`);
  }
  const nsEntries = Array.from(bucket.namespaces.entries()).sort(([a], [b]) => a.localeCompare(b));
  for (const [alias, isType] of nsEntries) {
    lines.push(`${isType ? 'import type' : 'import'} * as ${alias} from '${specifier}';`);
  }
  const values = Array.from(bucket.values).sort((a, b) => a.localeCompare(b));
  const types = Array.from(bucket.types)
    .filter((t) => !bucket.values.has(t))
    .sort((a, b) => a.localeCompare(b));
  if (values.length > 0 || types.length > 0) {
    lines.push(formatNamedSpecifiers('import', specifier, values, types));
  }
  return lines;
}

function formatReExportBucket(specifier: string, bucket: ReExportBucket): ReadonlyArray<string> {
  const values = Array.from(bucket.values).sort((a, b) => a.localeCompare(b));
  const types = Array.from(bucket.types)
    .filter((t) => !bucket.values.has(t))
    .sort((a, b) => a.localeCompare(b));
  if (values.length === 0 && types.length === 0) return [];
  return [formatNamedSpecifiers('export', specifier, values, types)];
}

export class TsModuleBuilder {
  private readonly directive?: TsModuleDirective;
  private readonly headerComment?: string;
  private readonly imports = new Map<string, NamedImportBucket>();
  private readonly reExports = new Map<string, ReExportBucket>();
  private readonly blocks: string[] = [];

  constructor(options: TsModuleBuilderOptions = {}) {
    this.directive = options.directive;
    this.headerComment = options.headerComment;
  }

  private ensureImportBucket(specifier: string): NamedImportBucket {
    let bucket = this.imports.get(specifier);
    if (!bucket) {
      bucket = {
        sideEffect: false,
        values: new Set<string>(),
        types: new Set<string>(),
        namespaces: new Map<string, boolean>(),
      };
      this.imports.set(specifier, bucket);
    }
    return bucket;
  }

  private ensureReExportBucket(specifier: string): ReExportBucket {
    let bucket = this.reExports.get(specifier);
    if (!bucket) {
      bucket = { values: new Set<string>(), types: new Set<string>() };
      this.reExports.set(specifier, bucket);
    }
    return bucket;
  }

  addSideEffectImport(specifier: string): this {
    this.ensureImportBucket(specifier).sideEffect = true;
    return this;
  }

  addDefaultImport(specifier: string, alias: string): this {
    this.ensureImportBucket(specifier).defaultName = alias;
    return this;
  }

  addNamespaceImport(specifier: string, alias: string, isType = false): this {
    const bucket = this.ensureImportBucket(specifier);
    const prev = bucket.namespaces.get(alias);
    bucket.namespaces.set(alias, prev === false ? false : isType);
    return this;
  }

  addImport(specifier: string, names: ReadonlyArray<string> | string): this {
    const bucket = this.ensureImportBucket(specifier);
    for (const raw of toArray(names)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('type ')) {
        bucket.types.add(trimmed.slice(5).trim());
      } else {
        bucket.values.add(trimmed);
      }
    }
    return this;
  }

  addTypeImport(specifier: string, names: ReadonlyArray<string> | string): this {
    const bucket = this.ensureImportBucket(specifier);
    for (const raw of toArray(names)) {
      const trimmed = raw.trim();
      if (trimmed) bucket.types.add(trimmed);
    }
    return this;
  }

  addReExport(specifier: string, names: ReadonlyArray<string> | string, isType = false): this {
    const bucket = this.ensureReExportBucket(specifier);
    for (const raw of toArray(names)) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      if (isType || trimmed.startsWith('type ')) {
        bucket.types.add(trimmed.startsWith('type ') ? trimmed.slice(5).trim() : trimmed);
      } else {
        bucket.values.add(trimmed);
      }
    }
    return this;
  }

  addRaw(code: string): this {
    const trimmed = code.trim();
    if (trimmed.length > 0) {
      this.blocks.push(trimmed);
    }
    return this;
  }

  addConst(name: string, expr: string, options: TsConstOptions = {}): this {
    const exportPrefix = options.exported === false ? '' : 'export ';
    const typeSuffix = options.typeAnnotation ? `: ${options.typeAnnotation}` : '';
    const constSuffix = options.asConst ? ' as const' : '';
    this.blocks.push(`${exportPrefix}const ${name}${typeSuffix} = ${expr}${constSuffix};`);
    return this;
  }

  addTypeAlias(name: string, typeExpr: string, options: TsTypeAliasOptions = {}): this {
    const exportPrefix = options.exported === false ? '' : 'export ';
    const typeParams = options.typeParams ? `<${options.typeParams}>` : '';
    this.blocks.push(`${exportPrefix}type ${name}${typeParams} = ${typeExpr};`);
    return this;
  }

  addFunction(spec: TsFunctionSpec): this {
    const exportPrefix = spec.exported === false ? '' : 'export ';
    const asyncPrefix = spec.async ? 'async ' : '';
    const typeParams = spec.typeParams ? `<${spec.typeParams}>` : '';
    const params = spec.params ?? '';
    const returnType = spec.returnType ? `: ${spec.returnType}` : '';
    const bodyLines = typeof spec.body === 'string' ? spec.body.split('\n') : spec.body;
    const indented = bodyLines.map((line) => (line.length > 0 ? `  ${line}` : '')).join('\n');
    this.blocks.push(
      `${exportPrefix}${asyncPrefix}function ${spec.name}${typeParams}(${params})${returnType} {\n${indented}\n}`
    );
    return this;
  }

  addBlock(header: string, lines: ReadonlyArray<string>, footer = '}'): this {
    const body = lines.map((line) => (line.length > 0 ? `  ${line}` : '')).join('\n');
    this.blocks.push(`${header}\n${body}\n${footer}`);
    return this;
  }

  build(): string {
    const head: string[] = [];
    if (this.directive) {
      head.push(`${this.directive};`);
    }
    if (this.headerComment) {
      const comment = this.headerComment.startsWith('//')
        ? this.headerComment
        : `// ${this.headerComment}`;
      head.push(comment);
    }

    const importLines = Array.from(this.imports.entries())
      .sort(([a], [b]) => compareSpecifiers(a, b))
      .flatMap(([spec, bucket]) => formatImportBucket(spec, bucket));

    const reExportLines = Array.from(this.reExports.entries())
      .sort(([a], [b]) => compareSpecifiers(a, b))
      .flatMap(([spec, bucket]) => formatReExportBucket(spec, bucket));

    const sections: string[] = [];
    if (head.length > 0) {
      sections.push(
        importLines.length > 0 ? [...head, ...importLines].join('\n') : head.join('\n')
      );
    } else if (importLines.length > 0) {
      sections.push(importLines.join('\n'));
    }

    if (reExportLines.length > 0) {
      sections.push(reExportLines.join('\n'));
    }
    for (const block of this.blocks) {
      sections.push(block);
    }

    return sections.length > 0 ? `${sections.join('\n\n')}\n` : '';
  }
}
