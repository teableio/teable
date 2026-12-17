/* eslint-disable sonarjs/cognitive-complexity */
import { ConflictException, Injectable } from '@nestjs/common';
import {
  FieldType,
  CellValueType,
  DbFieldType,
  PRIMARY_SUPPORTED_TYPES,
  Relationship,
  DriverClient,
  getValidFilterOperators,
  HttpErrorCode,
  LinkFieldCore,
} from '@teable/core';
import type {
  IFilter,
  IFilterItem,
  IFilterSet,
  ILinkFieldOptions,
  IUpdateFieldRo,
} from '@teable/core';
import type { Field } from '@teable/db-main-prisma';
import { getPrismaDbErrorCode, Prisma, PrismaService } from '@teable/db-main-prisma';
import { IntegrityIssueType, type IIntegrityCheckVo, type IIntegrityIssue } from '@teable/openapi';
import { Knex } from 'knex';
import { InjectModel } from 'nest-knexjs';
import { CustomHttpException } from '../../custom.exception';
import { InjectDbProvider } from '../../db-provider/db.provider';
import { IDbProvider } from '../../db-provider/db.provider.interface';
import type { IDataPrismaQueryExecutor } from '../../global/database-router.service';
import { DatabaseRouter } from '../../global/database-router.service';
import { DATA_KNEX } from '../../global/knex/knex.module';
import { baseDisplayName } from '../../utils/base-name';
import { FieldCacheService } from '../field-cache/field-cache.service';
import { FieldOpenApiV2Service } from '../field/open-api/field-open-api-v2.service';
import { ForeignKeyIntegrityService } from './foreign-key.service';
import { IntegrityPrimaryRepairService } from './integrity-primary-repair.service';
import { IntegrityRepairAccessService } from './integrity-repair-access.service';
import { LinkFieldIntegrityService } from './link-field.service';
import { UniqueIndexService } from './unique-index.service';

export type IntegrityScope = { baseId: string } | { tableId: string };
export type IntegrityTable = { id: string; name: string; baseId: string };
type IntegrityLinkField = Pick<
  Field,
  'id' | 'name' | 'dbFieldName' | 'isMultipleCellValue' | 'options'
>;
type IntegrityLinkTable = IntegrityTable & { dbTableName: string; fields: IntegrityLinkField[] };
type IntegrityFilter = {
  type?: IntegrityIssueType;
  types?: ReadonlySet<IntegrityIssueType>;
  fieldId?: string;
  emptyStringTableId?: string | null;
  missingPayloadAsEmpty?: boolean;
  requireOrphanReadAccess?: boolean;
  preflightBackfill?: boolean;
  skipRecordsFor?: (tableId: string, fieldId: string) => boolean;
};
type ScheduledRepair = { tableId: string; issue: IIntegrityIssue };

function matchesIntegrityTypes(
  filter: IntegrityFilter | undefined,
  ...types: IntegrityIssueType[]
) {
  return types.some(
    (type) => (!filter?.type || filter.type === type) && (!filter?.types || filter.types.has(type))
  );
}

function isLinkStructureIssue(type: IntegrityIssueType) {
  return (
    type === IntegrityIssueType.ForeignKeyNotFound ||
    type === IntegrityIssueType.ForeignKeyHostTableNotFound
  );
}

function rebuildsStoredLinks(type: IntegrityIssueType) {
  return (
    type === IntegrityIssueType.InvalidLinkReference ||
    type === IntegrityIssueType.MissingRecordReference
  );
}

/** Checks persisted metadata and physical link storage shared by both table engines. */
@Injectable()
export class LinkIntegrityService {
  constructor(
    private readonly prismaService: PrismaService,
    private readonly databaseRouter: DatabaseRouter,
    private readonly foreignKeyIntegrityService: ForeignKeyIntegrityService,
    private readonly linkFieldIntegrityService: LinkFieldIntegrityService,
    private readonly uniqueIndexService: UniqueIndexService,
    private readonly fieldOpenApiService: FieldOpenApiV2Service,
    private readonly primaryRepairService: IntegrityPrimaryRepairService,
    @InjectDbProvider() private readonly dbProvider: IDbProvider,
    @InjectModel(DATA_KNEX) private readonly knex: Knex,
    private readonly fieldCache: FieldCacheService,
    private readonly repairAccess: IntegrityRepairAccessService
  ) {}

  private findTables(scope: IntegrityScope, filter?: IntegrityFilter) {
    const includeLinks = matchesIntegrityTypes(
      filter,
      IntegrityIssueType.InvalidLinkReference,
      IntegrityIssueType.MissingRecordReference,
      IntegrityIssueType.SymmetricFieldNotFound
    );
    return this.prismaService.tableMeta.findMany({
      where:
        'tableId' in scope
          ? { id: scope.tableId, deletedTime: null }
          : { baseId: scope.baseId, deletedTime: null },
      select: {
        id: true,
        name: true,
        baseId: true,
        dbTableName: true,
        fields: {
          where: {
            id: includeLinks ? filter?.fieldId : { in: [] },
            type: FieldType.Link,
            OR: [{ isLookup: null }, { isLookup: false }],
            deletedTime: null,
          },
          select: {
            id: true,
            name: true,
            dbFieldName: true,
            isMultipleCellValue: true,
            options: true,
          },
        },
      },
    });
  }

  private throwTableNotFound(): never {
    throw new CustomHttpException('Table not found', HttpErrorCode.NOT_FOUND, {
      localization: { i18nKey: 'httpErrors.table.notFound' },
    });
  }

  async linkIntegrityCheck(baseId: string, tableId?: string): Promise<IIntegrityCheckVo> {
    return this.inspectLegacyLinks(baseId, tableId, false);
  }

  private async inspectLegacyLinks(
    baseId: string,
    tableId: string | undefined,
    forRepair: boolean
  ): Promise<IIntegrityCheckVo> {
    const base = await this.prismaService.base.findFirstOrThrow({
      where: { id: baseId, deletedTime: null },
      select: { id: true, name: true },
    });
    const tables = await this.findTables({ baseId });
    // The route guard only authorizes the path's baseId.
    if (tableId && !tables.some((table) => table.id === tableId)) this.throwTableNotFound();

    const baseName = baseDisplayName(base.name);
    const linkFieldIssues: IIntegrityCheckVo['linkFieldIssues'] = [];
    for await (const { table, issues } of this.checkTables(tables, false, {
      emptyStringTableId: tableId,
      requireOrphanReadAccess: forRepair,
    })) {
      linkFieldIssues.push({
        baseId,
        baseName,
        tableId: table.id,
        tableName: table.name,
        issues,
      });
    }
    // Include incoming cross-project links only when the caller can also operate the owner.
    const localTables = new Set(tables.map((table) => table.id));
    const incomingLinks = await this.prismaService.$queryRawUnsafe<
      (IntegrityLinkField & { tableId: string })[]
    >(this.dbProvider.optionsQuery(FieldType.Link, 'baseId', baseId));
    const byTable = new Map<string, IntegrityLinkField[]>();
    for (const field of incomingLinks) {
      if (localTables.has(field.tableId)) continue;
      const fields = byTable.get(field.tableId);
      if (fields) fields.push(field);
      else byTable.set(field.tableId, [field]);
    }
    if (byTable.size) {
      const owners = await this.prismaService.tableMeta.findMany({
        where: {
          id: { in: [...byTable.keys()] },
          deletedTime: null,
          base: { deletedTime: null, space: { deletedTime: null } },
        },
        select: {
          id: true,
          name: true,
          baseId: true,
          dbTableName: true,
          base: { select: { name: true } },
        },
      });
      const updateAllowed = new Map<string, boolean>();
      for (const owner of owners) {
        if (!updateAllowed.has(owner.baseId)) {
          updateAllowed.set(
            owner.baseId,
            await this.repairAccess.canUpdateInboundBase(owner.baseId)
          );
        }
        if (!updateAllowed.get(owner.baseId)) continue;
        const issues = await this.checkTableLinkFields(
          { ...owner, fields: byTable.get(owner.id)! },
          false
        );
        if (issues.length)
          linkFieldIssues.push({
            baseId: owner.baseId,
            baseName: baseDisplayName(owner.base.name),
            tableId: owner.id,
            tableName: owner.name,
            issues,
          });
      }
    }
    return { hasIssues: linkFieldIssues.length > 0, linkFieldIssues };
  }

  async assertTargetExists(scope: IntegrityScope, emptyStringTableId?: string | null) {
    if ('tableId' in scope || emptyStringTableId) {
      const table = await this.prismaService.tableMeta.findFirst({
        where:
          'tableId' in scope
            ? { id: scope.tableId, deletedTime: null }
            : { id: emptyStringTableId ?? undefined, baseId: scope.baseId, deletedTime: null },
        select: { id: true },
      });
      if (!table) this.throwTableNotFound();
    } else {
      await this.prismaService.base.findFirstOrThrow({
        where: { id: scope.baseId, deletedTime: null },
        select: { id: true },
      });
    }
  }

  async *checkSupplementalIntegrity(scope: IntegrityScope, filter?: IntegrityFilter) {
    const tables = await this.findTables(scope, filter);
    if ('tableId' in scope && tables.length === 0) this.throwTableNotFound();
    if (filter?.emptyStringTableId && !tables.some(({ id }) => id === filter.emptyStringTableId)) {
      this.throwTableNotFound();
    }
    yield* this.checkTables(tables, true, filter);
  }

  private async *checkTables(
    tables: IntegrityLinkTable[],
    supplementalOnly: boolean,
    filter?: IntegrityFilter
  ) {
    if (!tables.length) return;
    const tableIds = tables.map((table) => table.id);
    const fieldId = filter?.fieldId;
    const [references, filters, invalidPrimaries, missingPrimaries] = await Promise.all([
      matchesIntegrityTypes(filter, IntegrityIssueType.ReferenceFieldNotFound)
        ? this.checkReferenceField(tableIds, fieldId)
        : [],
      matchesIntegrityTypes(filter, IntegrityIssueType.InvalidFilterOperator)
        ? this.checkInvalidFilterOperators(tables[0].baseId, tableIds, fieldId)
        : [],
      matchesIntegrityTypes(
        filter,
        IntegrityIssueType.InvalidPrimaryType,
        IntegrityIssueType.InvalidPrimaryLookup
      )
        ? this.checkInvalidPrimary(tableIds, fieldId)
        : [],
      matchesIntegrityTypes(filter, IntegrityIssueType.MissingPrimary)
        ? this.checkMissingPrimary(fieldId ? tableIds.filter((id) => id === fieldId) : tableIds)
        : [],
    ]);
    const metadataIssues = new Map<string, IIntegrityIssue[]>();
    for (const issue of [...references, ...filters, ...invalidPrimaries, ...missingPrimaries]) {
      if (!issue.tableId || !matchesIntegrityTypes(filter, issue.type)) continue;
      const issues = metadataIssues.get(issue.tableId);
      if (issues) issues.push(issue);
      else metadataIssues.set(issue.tableId, [issue]);
    }

    for (const table of tables) {
      const issues = metadataIssues.get(table.id) ?? [];
      if (table.fields.length) {
        issues.push(...(await this.checkTableLinkFields(table, supplementalOnly, filter)));
      }
      if (!supplementalOnly) {
        issues.push(...(await this.uniqueIndexService.checkUniqueIndex(table)));
      }
      if (
        matchesIntegrityTypes(filter, IntegrityIssueType.EmptyString) &&
        (filter?.emptyStringTableId === undefined
          ? supplementalOnly
          : table.id === filter.emptyStringTableId)
      ) {
        // A failed link backfill or a pending unique index does not prevent text cleanup.
        if (!filter?.skipRecordsFor?.(table.id, '')) {
          issues.push(...(await this.checkEmptyString(table.id, fieldId)));
        }
      }
      if (issues.length) yield { table, issues };
    }
  }

  // Detect primary fields that break base duplication / symmetric link generation:
  //   1. Lookup-ish primaries — isLookup, isConditionalLookup, or stray lookupOptions.
  //      Origin: convertField path before T3367 (e.g. AI flipped Employee→lookup).
  //   2. Unsupported-type primaries — link/checkbox/attachment/rollup as primary.
  //      Origin: bulk createFieldsByRo (duplicate/import/AI), now blocked at the source.
  // Both states make `findFirstOrThrow({tableId, isPrimary: true})` return a field that can't
  // serve as a static lookupFieldId for symmetric links.
  private async checkInvalidPrimary(
    tableIds: string[],
    fieldId?: string
  ): Promise<IIntegrityIssue[]> {
    const fields = await this.prismaService.field.findMany({
      where: {
        id: fieldId,
        deletedTime: null,
        isPrimary: true,
        tableId: { in: tableIds },
        OR: [
          { isLookup: true },
          { isConditionalLookup: true },
          { lookupOptions: { not: null } },
          { type: { notIn: Array.from(PRIMARY_SUPPORTED_TYPES) } },
        ],
      },
      select: {
        id: true,
        name: true,
        type: true,
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: true,
        tableId: true,
        table: { select: { name: true } },
      },
    });

    return fields.map((f) => {
      const isLookupish = f.isLookup || f.isConditionalLookup || f.lookupOptions !== null;
      const type = isLookupish
        ? IntegrityIssueType.InvalidPrimaryLookup
        : IntegrityIssueType.InvalidPrimaryType;
      const reason = isLookupish
        ? 'is incorrectly configured as a lookup field'
        : `has unsupported type "${f.type}"`;
      return {
        fieldId: f.id,
        tableId: f.tableId,
        type,
        message: `Primary field "${f.name}" in table "${f.table.name}" ${reason}, which breaks project duplication. Fixing will demote it and promote an existing eligible field as primary; if no candidate qualifies, a new formula field mirroring the current value is added and the bad primary is renamed with a "(before-fix)" suffix.`,
      };
    });
  }

  // Detect tables that have no primary field at all. `field-supplement.generateSymmetricField`
  // does `findFirstOrThrow({tableId, isPrimary: true})` when creating link fields during base
  // duplication; a missing primary makes that throw.
  private async checkMissingPrimary(tableIds: string[]): Promise<IIntegrityIssue[]> {
    const tables = await this.prismaService.tableMeta.findMany({
      where: {
        id: { in: tableIds },
        deletedTime: null,
        fields: { none: { isPrimary: true, deletedTime: null } },
      },
      select: { id: true, name: true },
    });

    return tables.map((t) => ({
      // fieldId is required by the schema; use tableId as a stable placeholder so the fix
      // dispatcher can locate the table without a real field reference.
      fieldId: t.id,
      tableId: t.id,
      type: IntegrityIssueType.MissingPrimary,
      message: `Table "${t.name}" has no primary field, which breaks project duplication. Fixing will promote the first existing eligible field as primary, or add a new "Name" text field if none qualifies.`,
    }));
  }

  private async checkReferenceField(
    tableIds: string[],
    fieldId?: string
  ): Promise<IIntegrityIssue[]> {
    if (fieldId) {
      const [active, referenced] = await Promise.all([
        this.prismaService.field.findFirst({
          where: { id: fieldId, deletedTime: null },
          select: { id: true },
        }),
        this.prismaService.reference.findMany({
          where: { OR: [{ fromFieldId: fieldId }, { toFieldId: fieldId }] },
          select: { fromFieldId: true, toFieldId: true },
        }),
      ]);
      if (active || !referenced.length) return [];
      const peers = referenced.map(({ fromFieldId, toFieldId }) =>
        fromFieldId === fieldId ? toFieldId : fromFieldId
      );
      const tables = await this.prismaService.field.findMany({
        where: { id: { in: peers }, tableId: { in: tableIds }, deletedTime: null },
        select: { tableId: true },
        distinct: ['tableId'],
      });
      return tables.map(({ tableId }) => ({
        fieldId,
        tableId,
        type: IntegrityIssueType.ReferenceFieldNotFound,
        message: `Reference field ${fieldId} is missing or deleted`,
      }));
    }
    const activeFields = await this.prismaService.field.findMany({
      where: { tableId: { in: tableIds }, deletedTime: null },
      select: { id: true, tableId: true },
    });
    const tableByFieldId = new Map(activeFields.map((field) => [field.id, field.tableId]));
    const activeFieldIds = [...tableByFieldId.keys()];
    if (!activeFieldIds.length) return [];

    const references = await this.prismaService.reference.findMany({
      where: {
        OR: [{ fromFieldId: { in: activeFieldIds } }, { toFieldId: { in: activeFieldIds } }],
      },
    });
    const peerIds = new Set<string>();
    for (const { fromFieldId, toFieldId } of references) {
      if (!tableByFieldId.has(fromFieldId)) peerIds.add(fromFieldId);
      if (!tableByFieldId.has(toFieldId)) peerIds.add(toFieldId);
    }
    if (!peerIds.size) return [];
    const livePeers = await this.prismaService.field.findMany({
      where: { id: { in: [...peerIds] }, deletedTime: null },
      select: { id: true },
    });
    for (const { id } of livePeers) peerIds.delete(id);

    const issues = new Map<string, IIntegrityIssue>();
    for (const { fromFieldId, toFieldId } of references) {
      const danglingId = peerIds.has(fromFieldId) ? fromFieldId : toFieldId;
      if (!peerIds.has(danglingId)) continue;
      const tableId = tableByFieldId.get(danglingId === fromFieldId ? toFieldId : fromFieldId);
      if (!tableId) continue;
      issues.set(`${tableId}:${danglingId}`, {
        fieldId: danglingId,
        tableId,
        type: IntegrityIssueType.ReferenceFieldNotFound,
        message: `Reference field ${danglingId} is missing or deleted`,
      });
    }
    return [...issues.values()];
  }

  // eslint-disable-next-line sonarjs/cognitive-complexity
  private async checkTableLinkFields(
    table: IntegrityLinkTable,
    supplementalOnly: boolean,
    filter?: IntegrityFilter
  ): Promise<IIntegrityIssue[]> {
    const issues: IIntegrityIssue[] = [];
    const checkOrphans = matchesIntegrityTypes(filter, IntegrityIssueType.MissingRecordReference);
    const checkPayload = matchesIntegrityTypes(filter, IntegrityIssueType.InvalidLinkReference);
    const checkPair = matchesIntegrityTypes(filter, IntegrityIssueType.SymmetricFieldNotFound);

    for (const field of table.fields) {
      if (filter?.skipRecordsFor?.(table.id, field.id)) continue;
      const options = JSON.parse(field.options as string) as ILinkFieldOptions;
      if (
        options.symmetricFieldId &&
        filter?.skipRecordsFor?.(options.foreignTableId, options.symmetricFieldId)
      ) {
        continue;
      }

      // Native symmetry rules require a stored counterpart id.
      if (checkPair && !options.isOneWay && !options.symmetricFieldId) {
        issues.push({
          fieldId: field.id,
          type: IntegrityIssueType.SymmetricFieldNotFound,
          message: `Link "${field.name}" has no paired field configured.`,
        });
      }
      if (supplementalOnly && !checkOrphans && !checkPayload) continue;

      const foreignTable = await this.prismaService.tableMeta.findFirst({
        where: { id: options.foreignTableId, deletedTime: null },
        select: { id: true, baseId: true, dbTableName: true },
      });

      if (!foreignTable && !supplementalOnly) {
        issues.push({
          fieldId: field.id,
          type: IntegrityIssueType.ForeignTableNotFound,
          message: `Foreign table with ID ${options.foreignTableId} not found for link field (Field Name: ${field.name}, Field ID: ${field.id}) in table ${table.name}`,
        });
      }

      if (!foreignTable && supplementalOnly) continue;
      // Cross-base links may route their related tables to different databases.
      if (
        foreignTable &&
        foreignTable.baseId !== table.baseId &&
        (await this.databaseRouter.getDataDatabaseForBase(foreignTable.baseId)).cacheKey !==
          (await this.databaseRouter.getDataDatabaseForBase(table.baseId)).cacheKey
      ) {
        if (!supplementalOnly)
          issues.push({
            fieldId: field.id,
            type: IntegrityIssueType.ForeignKeyHostTableNotFound,
            message: `Link storage for "${field.name}" spans separate data databases.`,
          });
        continue;
      }

      const crossProject = foreignTable != null && foreignTable.baseId !== table.baseId;
      const hostOutsideProject =
        crossProject &&
        (options.fkHostTableName === foreignTable.dbTableName ||
          options.fkHostTableName.startsWith(`${foreignTable.baseId}.junction_`));
      if (
        !filter?.preflightBackfill &&
        hostOutsideProject &&
        !(await this.repairAccess.canReadAllRecords(foreignTable.id, []))
      ) {
        continue;
      }

      let canCheckLinks = false;
      const tableExistsSql = this.dbProvider.checkTableExist(options.fkHostTableName);
      const dataPrisma = await this.databaseRouter.dataPrismaExecutorForTable(table.id, {
        useTransaction: true,
      });
      const tableExists = await dataPrisma.$queryRawUnsafe<{ exists: boolean }[]>(tableExistsSql);
      const hostTableExists = tableExists[0].exists;

      if (!hostTableExists) {
        if (supplementalOnly) {
          if (filter?.preflightBackfill) await this.assertBackfillAccess(table.id, field.id);
          continue;
        }
        issues.push({
          fieldId: field.id,
          type: IntegrityIssueType.ForeignKeyHostTableNotFound,
          message: `Foreign key host table ${options.fkHostTableName} not found for link field (Field Name: ${field.name}, Field ID: ${field.id}) in table ${table.name}`,
        });
      } else {
        const selfKeyExists = await this.dbProvider.checkColumnExist(
          options.fkHostTableName,
          options.selfKeyName,
          dataPrisma
        );

        const foreignKeyExists = await this.dbProvider.checkColumnExist(
          options.fkHostTableName,
          options.foreignKeyName,
          dataPrisma
        );

        if (!selfKeyExists && !supplementalOnly) {
          issues.push({
            fieldId: field.id,
            type: IntegrityIssueType.ForeignKeyNotFound,
            message: `Self key name "${options.selfKeyName}" is missing for link field (Field Name: ${field.name}, Field ID: ${field.id}) in table ${table.name}`,
          });
        }

        if (!foreignKeyExists && !supplementalOnly) {
          issues.push({
            fieldId: field.id,
            type: IntegrityIssueType.ForeignKeyNotFound,
            message: `Foreign key name "${options.foreignKeyName}" is missing for link field (Field Name: ${field.name}, Field ID: ${field.id}) in table ${table.name}`,
          });
        }
        canCheckLinks = selfKeyExists && foreignKeyExists;
        if (filter?.preflightBackfill) {
          const junction =
            options.relationship === Relationship.ManyMany ||
            (options.relationship === Relationship.OneMany && options.isOneWay);
          if (
            !canCheckLinks ||
            (junction &&
              (!(await this.dbProvider.checkColumnExist(
                options.fkHostTableName,
                '__id',
                dataPrisma
              )) ||
                !(await this.dbProvider.checkColumnExist(
                  options.fkHostTableName,
                  '__order',
                  dataPrisma
                ))))
          ) {
            await this.assertBackfillAccess(table.id, field.id);
          }
          if (
            hostOutsideProject &&
            !(await this.repairAccess.canReadAllRecords(foreignTable.id, []))
          )
            continue;
        }
      }

      if (!supplementalOnly && options.symmetricFieldId) {
        const symmetricField = await this.prismaService.field.findFirst({
          where: { id: options.symmetricFieldId, deletedTime: null },
        });

        if (!symmetricField) {
          issues.push({
            fieldId: field.id,
            type: IntegrityIssueType.SymmetricFieldNotFound,
            message: `Symmetric field ID ${options.symmetricFieldId} not found for link field (Field Name: ${field.name}, Field ID: ${field.id}) in table ${table.name}`,
          });
        }
      }

      if (!foreignTable || !canCheckLinks) continue;
      if (!this.isLinkHost(options, table, foreignTable)) continue;
      const linkField = { ...field, options };
      const unvalidated =
        this.dbProvider.driver === DriverClient.Pg &&
        (await this.foreignKeyIntegrityService.hasUnvalidatedConstraint(table.id, options));
      let scanOrphans = checkOrphans && (!supplementalOnly || unvalidated);
      if (unvalidated || scanOrphans) {
        const mirror = await this.findRepairMirror(table.id, field.id, options);
        const foreignFields = mirror ? [mirror.fieldId] : [];
        if (filter?.requireOrphanReadAccess && (unvalidated || supplementalOnly)) {
          await this.repairAccess.assertRecordRead(table.id, [field.id]);
          await this.repairAccess.assertRecordRead(foreignTable.id, foreignFields);
        } else if (
          !(await this.repairAccess.canReadAllRecords(table.id, [field.id])) ||
          !(await this.repairAccess.canReadAllRecords(foreignTable.id, foreignFields))
        ) {
          // A payload mismatch can also reveal an orphan under a NOT VALID constraint.
          if (unvalidated || hostOutsideProject) continue;
          scanOrphans = false;
        }
      }
      if (scanOrphans) {
        issues.push(
          ...(await this.foreignKeyIntegrityService.getIssues(
            table.id,
            linkField,
            supplementalOnly
          ))
        );
      }
      if (checkPayload) {
        issues.push(
          ...(await this.linkFieldIntegrityService.getIssues(table.id, linkField, {
            missingPayloadAsEmpty: filter?.missingPayloadAsEmpty,
          }))
        );
      }
    }

    return issues;
  }

  async checkEmptyString(tableId: string, fieldId?: string): Promise<IIntegrityIssue[]> {
    const prisma = this.prismaService.txClient();
    const fields = await prisma.field.findMany({
      where: {
        id: fieldId,
        tableId,
        deletedTime: null,
        cellValueType: CellValueType.String,
        dbFieldType: DbFieldType.Text,
        isComputed: null,
      },
      select: {
        dbFieldName: true,
        id: true,
      },
    });

    if (!fields.length) return [];
    const dataPrisma = await this.databaseRouter.dataPrismaExecutorForTable(tableId, {
      useTransaction: true,
    });
    const { dbTableName } = await prisma.tableMeta.findFirstOrThrow({
      where: { id: tableId, deletedTime: null },
      select: { dbTableName: true },
    });

    const issues: IIntegrityIssue[] = [];

    for (const { dbFieldName, id: fieldId } of fields) {
      if (!(await this.dbProvider.checkColumnExist(dbTableName, dbFieldName, dataPrisma))) continue;
      const empty = this.knex(dbTableName)
        .select(this.knex.raw('1'))
        .where(dbFieldName, '')
        .limit(1);
      if ((await dataPrisma.$queryRawUnsafe<unknown[]>(empty.toQuery())).length) {
        issues.push({
          type: IntegrityIssueType.EmptyString,
          fieldId: fieldId,
          tableId,
          message: `Empty string cell value found in field: ${dbFieldName}`,
        });
      }
    }

    return issues;
  }

  private isLinkHost(
    options: ILinkFieldOptions,
    source: { baseId: string; dbTableName: string },
    target: { baseId: string; dbTableName: string }
  ): boolean {
    const host = options.fkHostTableName;
    const usesJunction =
      options.relationship === Relationship.ManyMany ||
      (options.relationship === Relationship.OneMany && options.isOneWay);
    const isEndpoint = host === source.dbTableName || host === target.dbTableName;
    return usesJunction
      ? !isEndpoint &&
          (host.startsWith(`${source.baseId}.junction_`) ||
            host.startsWith(`${target.baseId}.junction_`))
      : isEndpoint;
  }

  private readonly assertDisplayRead = (tableId: string, fieldId: string) =>
    this.repairAccess.assertRecordRead(tableId, [fieldId]);

  private async assertRepairDisplayRead(
    options: Pick<ILinkFieldOptions, 'foreignTableId' | 'lookupFieldId'>
  ) {
    const display = await this.linkFieldIntegrityService.resolveRepairDisplayField(options);
    await this.assertDisplayRead(
      display?.tableId ?? options.foreignTableId,
      display?.id ?? options.lookupFieldId
    );
  }

  private async fixMissingForeignKeyColumns(
    fieldId: string,
    issueType?: IntegrityIssueType
  ): Promise<IIntegrityIssue | undefined> {
    const prisma = this.prismaService.txClient();
    const fieldRaw = await prisma.field.findFirst({
      where: {
        id: fieldId,
        type: FieldType.Link,
        OR: [{ isLookup: null }, { isLookup: false }],
        deletedTime: null,
      },
    });

    if (!fieldRaw) {
      return;
    }

    const linkField = new LinkFieldCore();
    linkField.dbFieldName = fieldRaw.dbFieldName;
    linkField.options = JSON.parse(fieldRaw.options as string) as ILinkFieldOptions;
    linkField.meta = fieldRaw.meta ? JSON.parse(fieldRaw.meta) : undefined;
    const options = linkField.options;
    const tableMeta = await prisma.tableMeta.findFirst({
      where: { id: fieldRaw.tableId, deletedTime: null },
      select: { dbTableName: true },
    });

    if (!tableMeta) {
      return;
    }

    if (options.relationship === Relationship.OneOne && options.foreignKeyName === '__id') {
      // Symmetric OneOne fields do not own the FK column.
      return;
    }

    const foreignTable =
      options.foreignTableId === fieldRaw.tableId
        ? tableMeta
        : await prisma.tableMeta.findFirst({
            where: { id: options.foreignTableId, deletedTime: null },
            select: { dbTableName: true },
          });
    const foreignDbTableName = foreignTable?.dbTableName;

    if (!foreignDbTableName) {
      return;
    }

    const mirror = await this.findJunctionRepairMirror(fieldRaw.tableId, fieldId, options);
    const source = { dbTableName: tableMeta.dbTableName, linkDbFieldName: fieldRaw.dbFieldName };
    return this.databaseRouter.dataPrismaTransactionForTable(fieldRaw.tableId, async (data) => {
      if (
        !(await this.restoreForeignKeyStorage(
          data,
          linkField,
          source.dbTableName,
          foreignDbTableName
        ))
      ) {
        return;
      }
      const { fkHostTableName, selfKeyName, foreignKeyName, relationship, isOneWay } = options;
      await this.backfillForeignKeysFromLinkColumn(data, {
        ...source,
        fkHostTableName,
        selfKeyName,
        foreignKeyName,
        relationship,
        isOneWay,
      });
      if (mirror) {
        // Merge the reciprocal evidence into the same junction before either payload is rebuilt.
        await this.backfillForeignKeysFromLinkColumn(data, {
          dbTableName: mirror.dbTableName,
          linkDbFieldName: mirror.dbFieldName,
          fkHostTableName,
          selfKeyName: foreignKeyName,
          foreignKeyName: selfKeyName,
          relationship,
          isOneWay,
        });
        const prepared = await this.linkFieldIntegrityService.prepareV2LinkCellRepair(
          fieldId,
          data,
          this.assertDisplayRead
        );
        const preparedMirror = await this.linkFieldIntegrityService.prepareV2LinkCellRepair(
          mirror.fieldId,
          data,
          this.assertDisplayRead
        );
        await this.linkFieldIntegrityService.rebuildV2LinkCellValues(prepared, data);
        await this.linkFieldIntegrityService.rebuildV2LinkCellValues(preparedMirror, data);
      }
      return {
        type: issueType ?? IntegrityIssueType.ForeignKeyNotFound,
        fieldId,
        message: `Restored missing foreign key columns for link field (Field Name: ${fieldRaw.name}, Field ID: ${fieldId})`,
      };
    });
  }

  private async restoreForeignKeyStorage(
    dataPrisma: IDataPrismaQueryExecutor,
    linkField: LinkFieldCore,
    dbTableName: string,
    foreignDbTableName: string
  ): Promise<boolean> {
    const options = linkField.options;
    const [host] = await dataPrisma.$queryRawUnsafe<{ exists: boolean }[]>(
      this.dbProvider.checkTableExist(options.fkHostTableName)
    );

    if (host.exists) {
      const orderColumnName = linkField.getOrderColumnName();
      const [selfKeyExists, foreignKeyExists, orderColumnExists] = await Promise.all([
        this.dbProvider.checkColumnExist(options.fkHostTableName, options.selfKeyName, dataPrisma),
        this.dbProvider.checkColumnExist(
          options.fkHostTableName,
          options.foreignKeyName,
          dataPrisma
        ),
        orderColumnName
          ? this.dbProvider.checkColumnExist(options.fkHostTableName, orderColumnName, dataPrisma)
          : Promise.resolve(true),
      ]);

      const alterSchema = this.knex.schema.alterTable(options.fkHostTableName, (table) => {
        switch (options.relationship) {
          case Relationship.ManyMany: {
            if (!selfKeyExists) {
              table
                .string(options.selfKeyName)
                .references('__id')
                .inTable(dbTableName)
                .withKeyName(`fk_${options.selfKeyName}`);
            }
            if (!foreignKeyExists) {
              table
                .string(options.foreignKeyName)
                .references('__id')
                .inTable(foreignDbTableName)
                .withKeyName(`fk_${options.foreignKeyName}`);
            }
            if (orderColumnName && !orderColumnExists) {
              table.integer(orderColumnName).nullable();
            }
            break;
          }
          case Relationship.ManyOne:
          case Relationship.OneOne: {
            if (!foreignKeyExists) {
              table
                .string(options.foreignKeyName)
                .references('__id')
                .inTable(foreignDbTableName)
                .withKeyName(`fk_${options.foreignKeyName}`);
              if (options.relationship === Relationship.OneOne) {
                table.unique([options.foreignKeyName], {
                  indexName: `index_${options.foreignKeyName}`,
                });
              }
            }
            if (orderColumnName && !orderColumnExists) {
              table.integer(orderColumnName).nullable();
            }
            break;
          }
          case Relationship.OneMany: {
            if (options.isOneWay) {
              if (!selfKeyExists) {
                table
                  .string(options.selfKeyName)
                  .references('__id')
                  .inTable(dbTableName)
                  .withKeyName(`fk_${options.selfKeyName}`);
              }
              if (!foreignKeyExists) {
                table
                  .string(options.foreignKeyName)
                  .references('__id')
                  .inTable(foreignDbTableName)
                  .withKeyName(`fk_${options.foreignKeyName}`);
              }
              if (!selfKeyExists || !foreignKeyExists) {
                table.unique([options.selfKeyName, options.foreignKeyName], {
                  indexName: `index_${options.selfKeyName}_${options.foreignKeyName}`,
                });
              }
            } else {
              if (!selfKeyExists) {
                table
                  .string(options.selfKeyName)
                  .references('__id')
                  .inTable(dbTableName)
                  .withKeyName(`fk_${options.selfKeyName}`);
              }
              if (orderColumnName && !orderColumnExists) {
                table.integer(orderColumnName).nullable();
              }
            }
            break;
          }
          default:
            break;
        }
      });

      const alterSqls = alterSchema
        .toSQL()
        .map(({ sql }) => sql)
        .filter((sql) => sql && !sql.startsWith('PRAGMA'));

      for (const sql of alterSqls) {
        await dataPrisma.$executeRawUnsafe(sql);
      }
    } else {
      const sqls = this.dbProvider
        .createLinkForeignKeySchema(options, dbTableName, foreignDbTableName)
        .filter((sql) => sql && !sql.startsWith('PRAGMA'));
      if (!sqls.length) return false;
      for (const sql of sqls) {
        try {
          await dataPrisma.$executeRawUnsafe(sql);
        } catch (error) {
          if (
            error instanceof Prisma.PrismaClientKnownRequestError &&
            error.code === 'P2010' &&
            getPrismaDbErrorCode(error) === '42P07'
          ) {
            // Relation already exists; continue with the rest of the fix
            continue;
          }
          throw error;
        }
      }
    }
    return true;
  }

  private async backfillForeignKeysFromLinkColumn(
    dataPrisma: IDataPrismaQueryExecutor,
    params: {
      dbTableName: string;
      linkDbFieldName: string;
      fkHostTableName: string;
      selfKeyName: string;
      foreignKeyName: string;
      relationship: Relationship;
      isOneWay?: boolean;
    }
  ) {
    const {
      dbTableName,
      linkDbFieldName,
      fkHostTableName,
      selfKeyName,
      foreignKeyName,
      relationship,
      isOneWay,
    } = params;

    const linkColumnExists = await this.dbProvider.checkColumnExist(
      dbTableName,
      linkDbFieldName,
      dataPrisma
    );
    if (!linkColumnExists) {
      return;
    }

    const usesJunction =
      relationship === Relationship.ManyMany ||
      (relationship === Relationship.OneMany && Boolean(isOneWay));

    if (relationship === Relationship.ManyOne || relationship === Relationship.OneOne) {
      const foreignKeyExists = await this.dbProvider.checkColumnExist(
        fkHostTableName,
        foreignKeyName,
        dataPrisma
      );
      if (!foreignKeyExists) {
        return;
      }

      const query =
        this.dbProvider.driver === DriverClient.Pg
          ? this.knex(fkHostTableName)
              .update({
                [foreignKeyName]: this.knex.raw(`NULLIF(??->>'id','')`, [linkDbFieldName]),
              })
              .whereNotNull(linkDbFieldName)
              .whereNull(foreignKeyName)
              .toQuery()
          : this.knex(fkHostTableName)
              .update({
                [foreignKeyName]: this.knex.raw(`json_extract(??, '$.id')`, [linkDbFieldName]),
              })
              .whereNotNull(linkDbFieldName)
              .whereNull(foreignKeyName)
              .toQuery();

      await dataPrisma.$executeRawUnsafe(query);
      return;
    }

    if (relationship === Relationship.OneMany && !usesJunction) {
      const selfKeyExists = await this.dbProvider.checkColumnExist(
        fkHostTableName,
        selfKeyName,
        dataPrisma
      );
      if (!selfKeyExists) {
        return;
      }

      const query =
        this.dbProvider.driver === DriverClient.Pg
          ? this.knex
              .raw(
                `
                WITH pairs AS (
                  SELECT s.__id AS self_id,
                         (elem->>'id') AS foreign_id
                  FROM ?? AS s
                  JOIN LATERAL jsonb_array_elements(??.??) elem ON true
                  WHERE ??.?? IS NOT NULL
                ),
                dedup AS (
                  SELECT foreign_id, MIN(self_id) AS self_id
                  FROM pairs
                  WHERE foreign_id IS NOT NULL
                  GROUP BY foreign_id
                )
                UPDATE ?? AS f
                SET ?? = d.self_id
                FROM dedup d
                WHERE f.__id = d.foreign_id
                  AND f.?? IS NULL
                `,
                [
                  dbTableName,
                  's',
                  linkDbFieldName,
                  's',
                  linkDbFieldName,
                  fkHostTableName,
                  selfKeyName,
                  selfKeyName,
                ]
              )
              .toQuery()
          : this.knex
              .raw(
                `
                WITH pairs AS (
                  SELECT s.__id AS self_id,
                         json_extract(j.value, '$.id') AS foreign_id
                  FROM ?? AS s
                  JOIN json_each(??.??) j
                  WHERE ??.?? IS NOT NULL
                ),
                dedup AS (
                  SELECT foreign_id, MIN(self_id) AS self_id
                  FROM pairs
                  WHERE foreign_id IS NOT NULL
                  GROUP BY foreign_id
                )
                UPDATE ??
                SET ?? = (SELECT d.self_id FROM dedup d WHERE d.foreign_id = ??.__id)
                WHERE __id IN (SELECT foreign_id FROM dedup)
                  AND ?? IS NULL
                `,
                [
                  dbTableName,
                  's',
                  linkDbFieldName,
                  's',
                  linkDbFieldName,
                  fkHostTableName,
                  selfKeyName,
                  fkHostTableName,
                  selfKeyName,
                ]
              )
              .toQuery();

      await dataPrisma.$executeRawUnsafe(query);
      return;
    }

    if (!usesJunction) {
      return;
    }

    const [selfKeyExists, foreignKeyExists] = await Promise.all([
      this.dbProvider.checkColumnExist(fkHostTableName, selfKeyName, dataPrisma),
      this.dbProvider.checkColumnExist(fkHostTableName, foreignKeyName, dataPrisma),
    ]);
    if (!selfKeyExists || !foreignKeyExists) {
      return;
    }

    const query =
      this.dbProvider.driver === DriverClient.Pg
        ? this.knex
            .raw(
              `
              WITH pairs AS (
                SELECT s.__id AS self_id,
                       (elem->>'id') AS foreign_id
                FROM ?? AS s
                CROSS JOIN LATERAL jsonb_array_elements(
                  CASE WHEN jsonb_typeof(??.??::jsonb) = 'array' THEN ??.??::jsonb
                       ELSE jsonb_build_array(??.??::jsonb) END
                ) elem
              )
              INSERT INTO ?? (??, ??)
              SELECT DISTINCT p.self_id, p.foreign_id
              FROM pairs p
              WHERE p.foreign_id IS NOT NULL
                AND NOT EXISTS (
                  SELECT 1 FROM ?? j
                  WHERE j.?? = p.self_id AND j.?? = p.foreign_id
                )
              `,
              [
                dbTableName,
                's',
                linkDbFieldName,
                's',
                linkDbFieldName,
                's',
                linkDbFieldName,
                fkHostTableName,
                selfKeyName,
                foreignKeyName,
                fkHostTableName,
                selfKeyName,
                foreignKeyName,
              ]
            )
            .toQuery()
        : this.knex
            .raw(
              `
              WITH pairs AS (
                SELECT s.__id AS self_id,
                       json_extract(j.value, '$.id') AS foreign_id
                FROM ?? AS s
                JOIN json_each(CASE WHEN json_type(??.??) = 'array' THEN ??.??
                                    ELSE json_array(json(??.??)) END) j
              )
              INSERT INTO ?? (??, ??)
              SELECT DISTINCT p.self_id, p.foreign_id
              FROM pairs p
              WHERE p.foreign_id IS NOT NULL
                AND NOT EXISTS (
                  SELECT 1 FROM ?? j
                  WHERE j.?? = p.self_id AND j.?? = p.foreign_id
                )
              `,
              [
                dbTableName,
                's',
                linkDbFieldName,
                's',
                linkDbFieldName,
                's',
                linkDbFieldName,
                fkHostTableName,
                selfKeyName,
                foreignKeyName,
                fkHostTableName,
                selfKeyName,
                foreignKeyName,
              ]
            )
            .toQuery();

    await dataPrisma.$executeRawUnsafe(query);
  }

  async linkIntegrityFix(baseId: string, tableId?: string): Promise<IIntegrityIssue[]> {
    const { linkFieldIssues } = await this.inspectLegacyLinks(baseId, tableId, true);
    const candidates = new Map<string, ScheduledRepair>();
    for (const group of linkFieldIssues) {
      if (!group.tableId) continue;
      for (const issue of group.issues) {
        candidates.set(`${group.tableId}:${issue.fieldId}:${issue.type}`, {
          tableId: group.tableId,
          issue,
        });
      }
    }
    const repairs = await this.coalesceLinkStorageRepairs([...candidates.values()]);
    for (const repair of repairs) {
      await this.assertRepairAccess(repair.tableId, repair.issue);
      const blocked = await this.getRepairBlocker(repair.tableId, repair.issue);
      if (blocked) throw new ConflictException(blocked);
    }

    const fixed: IIntegrityIssue[] = [];
    // Restore structure, then remove orphaned relations, then reconcile other stored values.
    const priority = (type: IntegrityIssueType) => {
      if (type === IntegrityIssueType.MissingRecordReference) return 1;
      if (type === IntegrityIssueType.InvalidLinkReference) return 2;
      return 0;
    };
    repairs.sort((left, right) => priority(left.issue.type) - priority(right.issue.type));
    for (const { tableId: ownerTableId, issue } of repairs) {
      const result = await this.repairIssue(ownerTableId, issue);
      if (result) fixed.push(result);
    }
    return fixed;
  }

  private async coalesceLinkStorageRepairs(repairs: ScheduledRepair[]) {
    const physicalFieldIds = new Set<string>();
    for (const { issue } of repairs) {
      if (
        isLinkStructureIssue(issue.type) ||
        issue.type === IntegrityIssueType.MissingRecordReference
      ) {
        physicalFieldIds.add(issue.fieldId);
      }
    }
    if (!physicalFieldIds.size) return repairs;
    const fields = await this.prismaService.field.findMany({
      where: { id: { in: [...physicalFieldIds] }, deletedTime: null },
      select: {
        id: true,
        tableId: true,
        options: true,
        table: { select: { dbTableName: true, baseId: true } },
      },
    });
    const byField = new Map(fields.map((field) => [field.id, field]));
    const byStorage = new Map<
      string,
      { repair: ScheduledRepair; owner: boolean; options: ILinkFieldOptions; baseId: string }
    >();
    const result: ScheduledRepair[] = [];
    for (const repair of repairs) {
      const { issue } = repair;
      const field =
        isLinkStructureIssue(issue.type) || issue.type === IntegrityIssueType.MissingRecordReference
          ? byField.get(issue.fieldId)
          : undefined;
      if (!field?.options) {
        result.push(repair);
        continue;
      }
      const options = JSON.parse(field.options) as ILinkFieldOptions;
      const { fkHostTableName, selfKeyName, foreignKeyName } = options;
      // The paired field swaps self and foreign keys. Keep the table/column pairing
      // in the key so distinct inline FKs on the same host are never coalesced.
      const endpointKeys = [
        `${selfKeyName}:${field.tableId}`,
        `${foreignKeyName}:${options.foreignTableId}`,
      ].sort();
      const key = JSON.stringify([fkHostTableName, ...endpointKeys, issue.type]);
      const owner =
        fkHostTableName === field.table.dbTableName ||
        fkHostTableName.startsWith(`${field.table.baseId}.junction_`);
      const existing = byStorage.get(key);
      if (!existing || (owner && !existing.owner)) {
        byStorage.set(key, { repair, owner, options, baseId: field.table.baseId });
      }
    }
    for (const { repair, owner, options, baseId } of byStorage.values()) {
      if (!owner) {
        const foreign = await this.prismaService.tableMeta.findFirst({
          where: { id: options.foreignTableId, deletedTime: null },
          select: { baseId: true, dbTableName: true },
        });
        const host = options.fkHostTableName;
        // The local mirror can still report an issue in a readable foreign host.
        // Leave that storage alone if the request cannot repair its owning project.
        if (
          foreign &&
          foreign.baseId !== baseId &&
          (host === foreign.dbTableName || host.startsWith(`${foreign.baseId}.junction_`)) &&
          !(await this.repairAccess.canUpdateInboundBase(foreign.baseId))
        ) {
          continue;
        }
      }
      result.push(repair);
    }
    return result;
  }

  async getRepairBlocker(tableId: string, issue: IIntegrityIssue): Promise<string | undefined> {
    switch (issue.type) {
      case IntegrityIssueType.ForeignTableNotFound:
        return `${issue.message}. Restore or replace the linked table before repairing.`;
      case IntegrityIssueType.ForeignKeyNotFound:
      case IntegrityIssueType.ForeignKeyHostTableNotFound:
      case IntegrityIssueType.MissingRecordReference:
      case IntegrityIssueType.InvalidLinkReference:
      case IntegrityIssueType.SymmetricFieldNotFound: {
        const field = await this.prismaService.field.findFirst({
          where: { id: issue.fieldId, tableId, deletedTime: null },
          select: { options: true, table: { select: { baseId: true, dbTableName: true } } },
        });
        if (!field?.options) return 'The link no longer exists.';
        const options = JSON.parse(field.options) as ILinkFieldOptions;
        if (issue.type === IntegrityIssueType.SymmetricFieldNotFound) {
          if (options.symmetricFieldId) {
            return 'Use schema integrity repair to resolve the missing paired link.';
          }
          if (
            options.relationship === Relationship.OneMany ||
            (options.relationship === Relationship.OneOne && options.foreignKeyName === '__id')
          ) {
            return 'Restore or reconfigure the paired field. Its storage cannot be converted automatically.';
          }
          const incoming = await this.prismaService.$queryRawUnsafe<{ id: string }[]>(
            this.dbProvider.optionsQuery(FieldType.Link, 'symmetricFieldId', issue.fieldId)
          );
          if (incoming.length) {
            return 'Another field still points to this link. Restore its pairing manually.';
          }
        }
        if (options.relationship === Relationship.ManyMany && options.symmetricFieldId) {
          const paired = await this.prismaService.field.findFirst({
            where: {
              id: options.symmetricFieldId,
              tableId: options.foreignTableId,
              deletedTime: null,
            },
            select: { options: true },
          });
          if (
            paired?.options &&
            (JSON.parse(paired.options) as ILinkFieldOptions).fkHostTableName !==
              options.fkHostTableName
          ) {
            return 'The two link fields use different relation tables. Reconcile their storage before repairing this issue.';
          }
        }
        const foreign = await this.prismaService.tableMeta.findFirst({
          where: { id: options.foreignTableId, deletedTime: null },
          select: { baseId: true, dbTableName: true },
        });
        if (!foreign)
          return 'The linked table must exist before repairing its foreign key storage.';
        if (!this.isLinkHost(options, field.table, foreign)) {
          return 'The foreign key host could not be verified as storage owned by either linked table.';
        }
        if (isLinkStructureIssue(issue.type)) {
          try {
            await this.findJunctionRepairMirror(tableId, issue.fieldId, options);
          } catch (error) {
            if (error instanceof ConflictException) return error.message;
            throw error;
          }
        }
        if (
          foreign.baseId !== field.table.baseId &&
          (await this.databaseRouter.getDataDatabaseForBase(foreign.baseId)).cacheKey !==
            (await this.databaseRouter.getDataDatabaseForBase(field.table.baseId)).cacheKey
        )
          return 'Link storage across data databases requires a manual repair.';
        if (
          field.table.baseId !== foreign.baseId &&
          (foreign.dbTableName === options.fkHostTableName ||
            options.fkHostTableName.startsWith(`${foreign.baseId}.junction_`)) &&
          (isLinkStructureIssue(issue.type) ||
            issue.type === IntegrityIssueType.MissingRecordReference)
        ) {
          return 'Repair the foreign key storage from the project that owns the host table.';
        }
        if (rebuildsStoredLinks(issue.type)) {
          const data = await this.databaseRouter.dataPrismaExecutorForTable(tableId);
          try {
            await this.linkFieldIntegrityService.prepareV2LinkCellRepair(
              issue.fieldId,
              data,
              this.assertDisplayRead
            );
            if (issue.type === IntegrityIssueType.MissingRecordReference) {
              const mirror = await this.findRepairMirror(tableId, issue.fieldId, options);
              if (mirror) {
                await this.linkFieldIntegrityService.prepareV2LinkCellRepair(
                  mirror.fieldId,
                  data,
                  this.assertDisplayRead
                );
              }
            }
          } catch (error) {
            if (error instanceof ConflictException) return error.message;
            if (
              error instanceof CustomHttpException &&
              error.code === HttpErrorCode.RESTRICTED_RESOURCE
            ) {
              return 'Repair requires read access to the linked display field.';
            }
            throw error;
          }
        }
        return;
      }
      default:
        return;
    }
  }

  async assertBackfillAccess(tableId: string, fieldId: string) {
    await this.assertRepairAccess(tableId, {
      type: IntegrityIssueType.ForeignKeyNotFound,
      fieldId,
      message: 'Rebuild link storage from persisted record values',
    });
  }

  async assertRepairAccess(tableId: string, issue: IIntegrityIssue) {
    if (issue.type === IntegrityIssueType.EmptyString) {
      await this.repairAccess.assertRecordUpdate(tableId, [issue.fieldId]);
      return;
    }
    if (!rebuildsStoredLinks(issue.type) && !isLinkStructureIssue(issue.type)) return;
    const field = await this.prismaService.field.findFirstOrThrow({
      where: { id: issue.fieldId, tableId, deletedTime: null },
      select: { options: true, table: { select: { dbTableName: true } } },
    });
    const options = JSON.parse(field.options as string) as ILinkFieldOptions;
    await this.repairAccess.assertRecordUpdate(tableId, [issue.fieldId]);
    if (isLinkStructureIssue(issue.type)) {
      await this.repairAccess.assertRecordRead(tableId, [issue.fieldId]);
      const mirror = await this.findJunctionRepairMirror(tableId, issue.fieldId, options);
      if (mirror) {
        await this.repairAccess.assertRecordRead(options.foreignTableId, [mirror.fieldId]);
        await this.assertRepairDisplayRead(options);
        await this.assertRepairDisplayRead(mirror.options);
      } else {
        await this.repairAccess.assertRecordRead(options.foreignTableId, []);
      }
    } else {
      await this.assertRepairDisplayRead(options);
    }
    const writesForeignHost =
      (isLinkStructureIssue(issue.type) ||
        issue.type === IntegrityIssueType.MissingRecordReference) &&
      options.selfKeyName !== '__id' &&
      options.foreignKeyName === '__id' &&
      options.fkHostTableName !== field.table.dbTableName;
    const changesSymmetricRelation =
      (isLinkStructureIssue(issue.type) ||
        issue.type === IntegrityIssueType.MissingRecordReference) &&
      !options.isOneWay &&
      options.symmetricFieldId;
    if (writesForeignHost || changesSymmetricRelation) {
      await this.repairAccess.assertRecordUpdate(
        options.foreignTableId,
        options.symmetricFieldId ? [options.symmetricFieldId] : []
      );
    }
    if (issue.type === IntegrityIssueType.MissingRecordReference) {
      const mirror = await this.findRepairMirror(tableId, issue.fieldId, options);
      if (mirror) await this.assertRepairDisplayRead(mirror.options);
    }
  }

  private async findJunctionRepairMirror(
    tableId: string,
    fieldId: string,
    options: ILinkFieldOptions
  ) {
    if (options.relationship !== Relationship.ManyMany || options.isOneWay) return;
    const mirror = await this.findRepairMirror(tableId, fieldId, options);
    if (!mirror || mirror.options.relationship !== Relationship.ManyMany) {
      throw new ConflictException(
        'Restore the reciprocal link before rebuilding the shared junction.'
      );
    }
    return mirror;
  }

  private async findRepairMirror(tableId: string, fieldId: string, options: ILinkFieldOptions) {
    if (options.isOneWay || !options.symmetricFieldId) return;
    const mirror = await this.prismaService.field.findFirst({
      where: {
        id: options.symmetricFieldId,
        tableId: options.foreignTableId,
        type: FieldType.Link,
        OR: [{ isLookup: null }, { isLookup: false }],
        deletedTime: null,
      },
      select: {
        id: true,
        dbFieldName: true,
        options: true,
        table: { select: { dbTableName: true } },
      },
    });
    if (!mirror?.options) return;
    const paired = JSON.parse(mirror.options) as ILinkFieldOptions;
    if (
      !paired.isOneWay &&
      paired.foreignTableId === tableId &&
      paired.symmetricFieldId === fieldId &&
      paired.fkHostTableName === options.fkHostTableName &&
      paired.selfKeyName === options.foreignKeyName &&
      paired.foreignKeyName === options.selfKeyName
    ) {
      return {
        fieldId: mirror.id,
        options: paired,
        dbFieldName: mirror.dbFieldName,
        dbTableName: mirror.table.dbTableName,
      };
    }
  }

  private async repairMissingRecordReference(tableId: string, fieldId: string) {
    const field = await this.prismaService.field.findFirstOrThrow({
      where: { id: fieldId, tableId, deletedTime: null },
      select: { options: true },
    });
    const mirror = await this.findRepairMirror(
      tableId,
      fieldId,
      JSON.parse(field.options as string) as ILinkFieldOptions
    );
    return this.databaseRouter.dataPrismaTransactionForTable(tableId, async (data) => {
      const prepared = await this.linkFieldIntegrityService.prepareV2LinkCellRepair(
        fieldId,
        data,
        this.assertDisplayRead
      );
      const preparedMirror = mirror
        ? await this.linkFieldIntegrityService.prepareV2LinkCellRepair(
            mirror.fieldId,
            data,
            this.assertDisplayRead
          )
        : undefined;
      const fixed = await this.foreignKeyIntegrityService.fix(fieldId, data);
      if (fixed) {
        await this.linkFieldIntegrityService.rebuildV2LinkCellValues(prepared, data);
        if (preparedMirror) {
          await this.linkFieldIntegrityService.rebuildV2LinkCellValues(preparedMirror, data);
        }
      }
      return fixed;
    });
  }

  async repairIssue(tableId: string, issue: IIntegrityIssue): Promise<IIntegrityIssue | undefined> {
    const { fieldId, type } = issue;
    switch (type) {
      case IntegrityIssueType.MissingRecordReference:
        return this.repairMissingRecordReference(tableId, fieldId);
      case IntegrityIssueType.InvalidLinkReference:
        return this.linkFieldIntegrityService.fix(fieldId, this.assertDisplayRead);
      case IntegrityIssueType.ForeignKeyNotFound:
      case IntegrityIssueType.ForeignKeyHostTableNotFound:
        return this.fixMissingForeignKeyColumns(fieldId, type);
      case IntegrityIssueType.SymmetricFieldNotFound:
        return this.fixOneWayLinkField(fieldId);
      case IntegrityIssueType.ReferenceFieldNotFound:
        return this.fixReferenceField(tableId, fieldId);
      case IntegrityIssueType.UniqueIndexNotFound:
        return this.uniqueIndexService.fixUniqueIndex(tableId, fieldId);
      case IntegrityIssueType.EmptyString:
        return this.fixEmptyString(fieldId, tableId);
      case IntegrityIssueType.InvalidFilterOperator:
        return this.fixInvalidFilterOperator(fieldId);
      case IntegrityIssueType.InvalidPrimaryLookup:
      case IntegrityIssueType.InvalidPrimaryType:
        return this.primaryRepairService.fixInvalidPrimary(fieldId, type);
      case IntegrityIssueType.MissingPrimary:
        return this.primaryRepairService.fixMissingPrimary(tableId);
      default:
        throw new ConflictException(`No automatic repair is available. ${issue.message}`);
    }
  }

  private async fixReferenceField(
    tableId: string,
    fieldId: string
  ): Promise<IIntegrityIssue | undefined> {
    const active = await this.prismaService.field.findMany({
      where: { OR: [{ id: fieldId }, { tableId }], deletedTime: null },
      select: { id: true },
    });
    if (active.some(({ id }) => id === fieldId)) return;
    const ids = active.map(({ id }) => id);
    const deleted = await this.prismaService.reference.deleteMany({
      where: {
        OR: [
          { fromFieldId: fieldId, toFieldId: { in: ids } },
          { toFieldId: fieldId, fromFieldId: { in: ids } },
        ],
      },
    });
    if (!deleted.count) return;
    return {
      type: IntegrityIssueType.ReferenceFieldNotFound,
      fieldId,
      tableId,
      message: `Removed ${deleted.count} references to missing or deleted field ${fieldId}`,
    };
  }

  private async fixOneWayLinkField(fieldId: string): Promise<IIntegrityIssue | undefined> {
    const field = await this.prismaService.field.findFirstOrThrow({
      where: { id: fieldId, deletedTime: null },
    });

    const options = JSON.parse(field.options as string) as ILinkFieldOptions;

    // A dangling symmetric id may still require a physical storage conversion.
    // Keep that decision in the native rule's manual repair flow.
    if (options.symmetricFieldId) {
      throw new ConflictException(
        'Use schema integrity repair to resolve the missing paired link.'
      );
    }
    if (options.isOneWay) return;
    const incoming = await this.prismaService.$queryRawUnsafe<{ id: string }[]>(
      this.dbProvider.optionsQuery(FieldType.Link, 'symmetricFieldId', fieldId)
    );
    if (incoming.length) {
      throw new ConflictException(
        'Another field still points to this link. Restore its pairing manually.'
      );
    }
    const updated = await this.prismaService.field.updateMany({
      where: { id: fieldId, deletedTime: null, options: field.options },
      data: { options: JSON.stringify({ ...options, isOneWay: true }) },
    });
    if (!updated.count) return;
    this.fieldCache.invalidateTables(field.tableId);

    return {
      type: IntegrityIssueType.SymmetricFieldNotFound,
      fieldId: field.id,
      message: `Restored one-way link metadata for "${field.name}" without changing its storage.`,
    };
  }

  private async fixEmptyString(
    fieldId: string,
    tableId: string
  ): Promise<IIntegrityIssue | undefined> {
    const prisma = this.prismaService.txClient();
    const dataPrisma = await this.databaseRouter.dataPrismaExecutorForTable(tableId, {
      useTransaction: true,
    });

    const { dbTableName } = await prisma.tableMeta.findFirstOrThrow({
      where: { id: tableId, deletedTime: null },
      select: { dbTableName: true },
    });

    const { dbFieldName } = await prisma.field.findFirstOrThrow({
      where: { id: fieldId, tableId, deletedTime: null },
      select: { dbFieldName: true },
    });

    const sql = this.knex(dbTableName)
      .whereRaw('?? = ?', [dbFieldName, ''])
      .update({
        [dbFieldName]: null,
      })
      .toQuery();
    if (!(await dataPrisma.$executeRawUnsafe(sql))) return;

    return {
      type: IntegrityIssueType.EmptyString,
      fieldId,
      message: 'Empty string cell value fixed',
    };
  }

  private async checkInvalidFilterOperators(
    baseId: string,
    tableIds: string[],
    fieldId?: string
  ): Promise<IIntegrityIssue[]> {
    const issues: IIntegrityIssue[] = [];

    const fields = await this.prismaService.field.findMany({
      where: {
        id: fieldId,
        tableId: { in: tableIds },
        deletedTime: null,
        OR: [{ options: { not: null } }, { lookupOptions: { not: null } }],
      },
      select: { id: true, name: true, options: true, lookupOptions: true, tableId: true },
    });
    const filteredFields = [];
    const referencedFieldIds = new Set<string>();
    const collectFields = (filter: IFilterSet) => {
      for (const item of filter.filterSet ?? []) {
        if ('filterSet' in item) collectFields(item);
        else referencedFieldIds.add(item.fieldId);
      }
    };
    for (const field of fields) {
      const filters: IFilter[] = [];
      for (const raw of [field.options, field.lookupOptions]) {
        if (!raw) continue;
        try {
          const { filter } = JSON.parse(raw) as { filter?: IFilter };
          if (filter?.filterSet) {
            collectFields(filter);
            filters.push(filter);
          }
        } catch {
          // Ill-formed JSON is outside this operator check.
        }
      }
      if (filters.length) filteredFields.push({ field, filters });
    }
    if (!referencedFieldIds.size) return issues;
    const referencedFields = await this.prismaService.field.findMany({
      where: {
        id: { in: [...referencedFieldIds] },
        table: { baseId, deletedTime: null },
        deletedTime: null,
      },
      select: { id: true, name: true, type: true, cellValueType: true, isMultipleCellValue: true },
    });
    const fieldMap = new Map(referencedFields.map((field) => [field.id, field]));
    for (const { field, filters } of filteredFields) {
      for (const filter of filters) {
        const invalidOps = this.findInvalidFilterOperators(filter, fieldMap);
        if (invalidOps.length > 0) {
          const details = invalidOps
            .map((inv) => `"${inv.operator}" on "${inv.targetFieldName}"`)
            .join(', ');
          issues.push({
            type: IntegrityIssueType.InvalidFilterOperator,
            fieldId: field.id,
            tableId: field.tableId,
            message: `Field "${field.name}" has invalid filter operators: ${details}`,
          });
          break;
        }
      }
    }

    return issues;
  }

  private findInvalidFilterOperators(
    filter: IFilter | IFilterSet,
    fieldMap: Map<
      string,
      {
        name: string;
        type: string;
        cellValueType: string | null;
        isMultipleCellValue: boolean | null;
      }
    >
  ): Array<{ targetFieldId: string; targetFieldName: string; operator: string }> {
    const results: Array<{ targetFieldId: string; targetFieldName: string; operator: string }> = [];

    if (!filter?.filterSet) return results;

    for (const item of filter.filterSet) {
      if ('filterSet' in item) {
        results.push(...this.findInvalidFilterOperators(item as IFilterSet, fieldMap));
        continue;
      }

      const filterItem = item as IFilterItem;
      const targetField = fieldMap.get(filterItem.fieldId);
      if (!targetField) continue;

      const validOps = getValidFilterOperators({
        cellValueType: targetField.cellValueType as CellValueType,
        type: targetField.type as FieldType,
        isMultipleCellValue: targetField.isMultipleCellValue ?? undefined,
      });

      if (!(validOps as string[]).includes(filterItem.operator as string)) {
        results.push({
          targetFieldId: filterItem.fieldId,
          targetFieldName: targetField.name ?? filterItem.fieldId,
          operator: filterItem.operator,
        });
      }
    }

    return results;
  }

  private async fixInvalidFilterOperator(fieldId: string): Promise<IIntegrityIssue | undefined> {
    const fieldRaw = await this.prismaService.field.findFirst({
      where: { id: fieldId, deletedTime: null },
    });

    if (!fieldRaw) return;

    // Get all fields in the same base to validate filter operators
    const tableMeta = await this.prismaService.tableMeta.findFirst({
      where: { id: fieldRaw.tableId, deletedTime: null },
      select: { baseId: true },
    });
    if (!tableMeta) return;

    const tablesInBase = await this.prismaService.tableMeta.findMany({
      where: { baseId: tableMeta.baseId, deletedTime: null },
      select: { id: true },
    });

    const allFields = await this.prismaService.field.findMany({
      where: {
        tableId: { in: tablesInBase.map((t) => t.id) },
        deletedTime: null,
      },
      select: {
        id: true,
        type: true,
        cellValueType: true,
        isMultipleCellValue: true,
      },
    });

    const fieldMap = new Map(allFields.map((f) => [f.id, f]));
    const update: IUpdateFieldRo = {};

    if (fieldRaw.options) {
      try {
        const options = JSON.parse(fieldRaw.options);
        if (options.filter?.filterSet) {
          const cleaned = this.removeInvalidFilterItems(options.filter, fieldMap);
          const newFilter = cleaned?.filterSet?.length ? cleaned : null;
          if (JSON.stringify(newFilter) !== JSON.stringify(options.filter)) {
            update.options = { ...options, filter: newFilter };
          }
        }
      } catch {
        /* skip */
      }
    }

    if (fieldRaw.lookupOptions) {
      try {
        const lookupOptions = JSON.parse(fieldRaw.lookupOptions);
        if (lookupOptions.filter?.filterSet) {
          const cleaned = this.removeInvalidFilterItems(lookupOptions.filter, fieldMap);
          const newFilter = cleaned?.filterSet?.length ? cleaned : null;
          if (JSON.stringify(newFilter) !== JSON.stringify(lookupOptions.filter)) {
            update.lookupOptions = { ...lookupOptions, filter: newFilter };
          }
        }
      } catch {
        /* skip */
      }
    }

    if (!Object.keys(update).length) return;

    await this.fieldOpenApiService.updateField(fieldRaw.tableId, fieldId, update);

    return {
      type: IntegrityIssueType.InvalidFilterOperator,
      fieldId,
      message: `Removed invalid filter operators from field "${fieldRaw.name}"`,
    };
  }

  private removeInvalidFilterItems(
    filter: IFilterSet,
    fieldMap: Map<
      string,
      {
        type: string;
        cellValueType: string | null;
        isMultipleCellValue: boolean | null;
      }
    >
  ): IFilterSet {
    const filterSet: (IFilterItem | IFilterSet)[] = [];

    for (const item of filter.filterSet) {
      if ('filterSet' in item) {
        const nested = this.removeInvalidFilterItems(item, fieldMap);
        if (nested.filterSet.length > 0) {
          filterSet.push(nested);
        }
        continue;
      }

      const targetField = fieldMap.get(item.fieldId);
      if (!targetField) {
        // This repair only removes operators we proved incompatible. A field outside the
        // project's filter-validation scope may still be valid, including a linked project field.
        filterSet.push(item);
        continue;
      }

      const validOps = getValidFilterOperators({
        cellValueType: targetField.cellValueType as CellValueType,
        type: targetField.type as FieldType,
        isMultipleCellValue: targetField.isMultipleCellValue ?? undefined,
      });

      if ((validOps as string[]).includes(item.operator as string)) {
        filterSet.push(item);
      }
    }

    return { ...filter, filterSet };
  }
}
