import { Buffer } from 'node:buffer';

import {
  dbFieldNameInputSchema,
  domainError,
  type DomainError,
  type DotTeaStructure,
  type DotTeaSource,
  type IDotTeaParser,
  type NormalizedDotTeaField,
  type NormalizedDotTeaStructure,
} from '@teable/v2-core';
import { injectable } from '@teable/v2-di';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import unzipper from 'unzipper';
import { z } from 'zod';
import { normalizeFields } from './normalizer';
import { dropInapplicableOptions } from './normalizer/dropInapplicableOptions';
import { normalizeImportedFieldDependencies } from './normalizer/normalizeImportedConditions';

const dotTeaFieldSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().optional(),
    // structure.json is user-supplied; the name becomes a SQL identifier.
    dbFieldName: dbFieldNameInputSchema.optional(),
    type: z.string(),
    exportedAsText: z.boolean().optional(),
    isPrimary: z.boolean().optional(),
    isLookup: z.boolean().optional(),
    isConditionalLookup: z.boolean().optional(),
    options: z.record(z.string(), z.unknown()).optional(),
    lookupOptions: z.record(z.string(), z.unknown()).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    cellValueType: z.string().optional(),
    isMultipleCellValue: z.boolean().optional(),
    notNull: z.boolean().optional(),
    unique: z.boolean().optional(),
  })
  .passthrough();

const dotTeaViewSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().optional(),
    type: z.string().optional(),
  })
  .passthrough();

const dotTeaTableSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    fields: z.array(dotTeaFieldSchema),
    views: z.array(dotTeaViewSchema).optional(),
  })
  .passthrough();

const dotTeaStructureSchema = z
  .object({
    id: z.string().optional(),
    tables: z.array(dotTeaTableSchema),
  })
  .passthrough();

const streamToBuffer = async (source: AsyncIterable<Uint8Array>): Promise<Buffer> => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
};

const readStructureJson = async (zip: unzipper.CentralDirectory): Promise<string> => {
  const entry = zip.files.find((file: unzipper.File) => file.path === 'structure.json');
  if (!entry) {
    throw new Error('structure.json not found in dottea file');
  }
  const buffer = await entry.buffer();
  return buffer.toString('utf-8');
};

const allowedViewTypes = new Set(['grid', 'calendar', 'kanban', 'form', 'gallery', 'plugin']);

const relationshipReverse: Record<string, string> = {
  oneOne: 'oneOne',
  manyMany: 'manyMany',
  oneMany: 'manyOne',
  manyOne: 'oneMany',
};

const readOptionString = (
  options: Record<string, unknown> | undefined,
  key: string
): string | undefined =>
  typeof options?.[key] === 'string' ? (options[key] as string) : undefined;

const readTwoWayLinkMeta = (field: DotTeaStructure['tables'][number]['fields'][number]) => {
  if (!field.id || field.type !== 'link' || field.isLookup) return undefined;
  const options = field.options;
  if (options?.isOneWay) return undefined;
  const symmetricFieldId = readOptionString(options, 'symmetricFieldId');
  const foreignTableId = readOptionString(options, 'foreignTableId');
  const relationship = readOptionString(options, 'relationship');
  const fkHostTableName = readOptionString(options, 'fkHostTableName');
  const selfKeyName = readOptionString(options, 'selfKeyName');
  const foreignKeyName = readOptionString(options, 'foreignKeyName');
  if (
    !symmetricFieldId ||
    !foreignTableId ||
    !relationship ||
    !fkHostTableName ||
    !selfKeyName ||
    !foreignKeyName
  ) {
    return undefined;
  }
  return {
    id: field.id,
    symmetricFieldId,
    foreignTableId,
    relationship,
    fkHostTableName,
    selfKeyName,
    foreignKeyName,
  };
};

const matchesMissingInversePointer = (
  sourceTableId: string,
  source: NonNullable<ReturnType<typeof readTwoWayLinkMeta>>,
  other: DotTeaStructure['tables'][number]['fields'][number] | undefined
): other is DotTeaStructure['tables'][number]['fields'][number] & { id: string } => {
  if (!other?.id || other.id === source.id || other.type !== 'link' || other.isLookup) {
    return false;
  }
  const inverse = other.options;
  return Boolean(
    inverse &&
    !inverse.isOneWay &&
    !readOptionString(inverse, 'symmetricFieldId') &&
    readOptionString(inverse, 'foreignTableId') === sourceTableId &&
    readOptionString(inverse, 'relationship') === relationshipReverse[source.relationship] &&
    readOptionString(inverse, 'fkHostTableName') === source.fkHostTableName &&
    readOptionString(inverse, 'foreignKeyName') === source.selfKeyName &&
    readOptionString(inverse, 'selfKeyName') === source.foreignKeyName
  );
};

/**
 * A legacy archive may omit `symmetricFieldId` on one side of a two-way link.
 * Repair it only when the reciprocal field unambiguously points back with
 * matching storage keys; skip competing pairs.
 */
const repairMissingSymmetricPointers = (tables: DotTeaStructure['tables']) => {
  const fieldsByTable = new Map(
    tables
      .filter((table) => table.id)
      .map((table) => [
        table.id!,
        new Map(table.fields.filter((field) => field.id).map((field) => [field.id!, field])),
      ])
  );
  const pointers = new Map<string, string | null>();
  for (const table of tables) {
    if (!table.id) continue;
    for (const field of table.fields) {
      const meta = readTwoWayLinkMeta(field);
      if (!meta) continue;
      const other = fieldsByTable.get(meta.foreignTableId)?.get(meta.symmetricFieldId);
      if (!matchesMissingInversePointer(table.id, meta, other)) continue;
      pointers.set(other.id, pointers.has(other.id) ? null : meta.id);
    }
  }
  if (!pointers.size) return tables;
  return tables.map((table) => ({
    ...table,
    fields: table.fields.map((field) => {
      const symmetricFieldId = field.id ? pointers.get(field.id) : undefined;
      return symmetricFieldId
        ? { ...field, options: { ...field.options, symmetricFieldId } }
        : field;
    }),
  }));
};

const indicatesOneOneHost = (
  selfRaw: Record<string, unknown> | undefined,
  otherRaw: Record<string, unknown> | undefined
): boolean =>
  (readOptionString(selfRaw, 'selfKeyName') === '__id' &&
    readOptionString(selfRaw, 'foreignKeyName') !== '__id') ||
  (readOptionString(otherRaw, 'foreignKeyName') === '__id' &&
    readOptionString(otherRaw, 'selfKeyName') !== '__id');

const collectRawOptionsByFieldId = (rawTables: DotTeaStructure['tables']) => {
  const rawOptionsByFieldId = new Map<string, Record<string, unknown> | undefined>();
  for (const rawTable of rawTables) {
    for (const field of rawTable.fields) {
      if (field.id) rawOptionsByFieldId.set(field.id, field.options);
    }
  }
  return rawOptionsByFieldId;
};

const isTwoWayOneOneLink = (field: NormalizedDotTeaField): boolean =>
  Boolean(
    field.id &&
    field.type === 'link' &&
    field.options?.relationship === 'oneOne' &&
    !field.options.isOneWay
  );

const collectTwoWayOneOneFields = (
  rawTables: DotTeaStructure['tables'],
  normalizedFieldsByTable: NormalizedDotTeaField[][]
) => {
  const oneOneById = new Map<string, { tableId: string; options: Record<string, unknown> }>();
  for (let tableIndex = 0; tableIndex < rawTables.length; tableIndex++) {
    const tableId = rawTables[tableIndex]?.id;
    if (!tableId) continue;
    for (const field of normalizedFieldsByTable[tableIndex] ?? []) {
      if (isTwoWayOneOneLink(field)) {
        oneOneById.set(field.id!, { tableId, options: field.options! });
      }
    }
  }
  return { rawOptionsByFieldId: collectRawOptionsByFieldId(rawTables), oneOneById };
};

/**
 * Preserve which side of a reciprocal two-way `oneOne` link hosts the physical
 * FK column so ImportDotTeaStructureHandler does not allocate two independent
 * FK columns (one per side).
 */
const preserveReciprocalOneOneHosting = (
  rawTables: DotTeaStructure['tables'],
  normalizedFieldsByTable: NormalizedDotTeaField[][],
  sourceBaseId?: string
) => {
  const { rawOptionsByFieldId, oneOneById } = collectTwoWayOneOneFields(
    rawTables,
    normalizedFieldsByTable
  );
  for (const [id, entry] of oneOneById) {
    const otherId = readOptionString(entry.options, 'symmetricFieldId');
    if (!otherId || id >= otherId) continue;
    const other = oneOneById.get(otherId);
    if (
      !other ||
      readOptionString(other.options, 'symmetricFieldId') !== id ||
      other.tableId !== readOptionString(entry.options, 'foreignTableId') ||
      readOptionString(other.options, 'foreignTableId') !== entry.tableId
    ) {
      continue;
    }
    const selfRaw = rawOptionsByFieldId.get(id);
    const otherRaw = rawOptionsByFieldId.get(otherId);
    const otherIsHost =
      indicatesOneOneHost(otherRaw, selfRaw) && !indicatesOneOneHost(selfRaw, otherRaw);
    const [hostId, host, inverse] = otherIsHost ? [otherId, other, entry] : [id, entry, other];
    const fkHostTableName = `${sourceBaseId ?? 'bse_dottea'}.${host.tableId}`;
    Object.assign(host.options, {
      fkHostTableName,
      selfKeyName: '__id',
      foreignKeyName: `__fk_${hostId}`,
    });
    Object.assign(inverse.options, {
      fkHostTableName,
      selfKeyName: `__fk_${hostId}`,
      foreignKeyName: '__id',
    });
  }
};

@injectable()
export class DotTeaParser implements IDotTeaParser {
  async parseStructure(source: DotTeaSource): Promise<Result<DotTeaStructure, DomainError>> {
    try {
      const zip = await this.openZip(source);
      const json = await readStructureJson(zip);
      const raw = JSON.parse(json) as unknown;
      const parsed = dotTeaStructureSchema.safeParse(raw);
      if (!parsed.success) {
        return err(
          domainError.validation({
            message: 'Invalid dottea structure.json',
            details: z.formatError(parsed.error),
            code: 'dottea.structure_invalid',
            localization: { i18nKey: 'httpErrors.import.invalidDotteaStructure' },
          })
        );
      }

      return ok({
        ...(parsed.data.id ? { id: parsed.data.id } : {}),
        tables: parsed.data.tables,
      });
    } catch (error) {
      return err(domainError.fromUnknown(error, { code: 'dottea.parse_failed' }));
    }
  }

  async parseNormalizedStructure(
    source: DotTeaSource
  ): Promise<Result<NormalizedDotTeaStructure, DomainError>> {
    const structureResult = await this.parseStructure(source);
    if (structureResult.isErr()) {
      return err(structureResult.error);
    }

    return ok(DotTeaParser.normalizeStructure(structureResult.value));
  }

  static normalizeStructure(structure: DotTeaStructure): NormalizedDotTeaStructure {
    const repairedTables = repairMissingSymmetricPointers(structure.tables);
    const availableTableIds = new Set(
      repairedTables.flatMap((table) => (table.id ? [table.id] : []))
    );
    const fieldIdsByTableId = new Map(
      repairedTables.flatMap((table) =>
        table.id
          ? [
              [
                table.id,
                new Set(table.fields.flatMap((field) => (field.id ? [field.id] : []))),
              ] as const,
            ]
          : []
      )
    );

    const normalizedFields: NormalizedDotTeaField[][] = repairedTables.map((table) => [
      ...normalizeFields(table.fields, { availableTableIds, fieldIdsByTableId }),
    ]);
    normalizeImportedFieldDependencies(repairedTables, normalizedFields);
    preserveReciprocalOneOneHosting(repairedTables, normalizedFields, structure.id);
    const normalizedTables = repairedTables.map((table, index) => {
      return {
        ...(table.id ? { id: table.id } : {}),
        name: table.name,
        fields: normalizedFields[index].map((field, fieldIndex) =>
          dropInapplicableOptions(table.fields[fieldIndex], field)
        ),
        views: table.views
          ?.filter((view) => (view.type ? allowedViewTypes.has(view.type) : true))
          .map((view) => ({
            ...(view.id ? { id: view.id } : {}),
            name: view.name,
            type: view.type,
            ...(view.type !== 'plugin' && view.filter != null ? { filter: view.filter } : {}),
          })),
      };
    });

    return {
      ...(structure.id ? { id: structure.id } : {}),
      tables: normalizedTables,
    };
  }

  private async openZip(source: DotTeaSource): Promise<unzipper.CentralDirectory> {
    switch (source.type) {
      case 'buffer':
        return unzipper.Open.buffer(Buffer.from(source.data));
      case 'stream': {
        const buffer = await streamToBuffer(source.data);
        return unzipper.Open.buffer(buffer);
      }
      case 'path':
        return unzipper.Open.file(source.path);
    }
  }
}

export * from './normalizer';
