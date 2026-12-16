import {
  AbstractFieldVisitor,
  type AttachmentField,
  type AutoNumberField,
  type ButtonField,
  type CheckboxField,
  type ConditionalLookupField,
  type ConditionalRollupField,
  type CreatedByField,
  type CreatedTimeField,
  type DateField,
  type DomainError,
  type Field,
  type FormulaField,
  type LastModifiedByField,
  type LastModifiedTimeField,
  type LinkField,
  type LongTextField,
  type LookupField,
  type MultipleSelectField,
  type NumberField,
  type RatingField,
  type RollupField,
  type SingleLineTextField,
  type SingleSelectField,
  type UserField,
} from '@teable/v2-core';
import { ok, safeTry } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { ISchemaRule } from '../core/ISchemaRule';
import type { TableIdentifier } from '../helpers/StatementBuilders';
import { ColumnExistsRule } from './ColumnExistsRule';
import { ColumnUniqueConstraintRule } from './ColumnUniqueConstraintRule';
import { ConditionalMatchIndexRule } from './ConditionalMatchIndexRule';
import { FieldMetaRule } from './FieldMetaRule';
import { FkColumnRule } from './FkColumnRule';
import { ForeignKeyRule } from './ForeignKeyRule';
import { GeneratedColumnMetaRule } from './GeneratedColumnMetaRule';
import { GeneratedColumnRule } from './GeneratedColumnRule';
import { IndexRule } from './IndexRule';
import { JunctionTableExistsRule, type JunctionTableConfig } from './JunctionTableRule';
import {
  LinkManyManySharedJunctionRule,
  type RepointedLinkStorageOverride,
} from './LinkManyManySharedJunctionRule';
import { LinkSymmetricFieldRule } from './LinkSymmetricFieldRule';
import { LinkValueColumnRule } from './LinkValueColumnRule';
import { NotNullConstraintRule } from './NotNullConstraintRule';
import { OrderColumnRule } from './OrderColumnRule';
import { ReferenceRule } from './ReferenceRule';
import { SelectOptionsMetaRule } from './SelectOptionsMetaRule';
import { UniqueIndexRule } from './UniqueIndexRule';

/**
 * Context needed for creating field schema rules.
 */
export interface FieldSchemaRulesContext {
  /** Current table schema */
  schema: string | null;
  /** Current table name */
  tableName: string;
  /** Current table ID */
  tableId: string;
  /** Known logical table ID to physical table location mapping for batch schema creation. */
  tableLocationsById?: ReadonlyMap<string, TableIdentifier>;
  /** Whether the target physical tables are newly-created and empty. */
  optimizeForEmptyTables?: boolean;
  /** Session-scoped overrides for link fields whose junction storage was repointed mid-run. */
  linkStorageOverrides?: ReadonlyMap<string, RepointedLinkStorageOverride>;
}

/**
 * Visitor that creates schema rules for each field type.
 */
export class FieldSchemaRulesVisitor extends AbstractFieldVisitor<ReadonlyArray<ISchemaRule>> {
  constructor(private readonly ctx: FieldSchemaRulesContext) {
    super();
  }

  private createStoredGeneratedColumnRules(
    field:
      | CreatedTimeField
      | LastModifiedTimeField
      | CreatedByField
      | LastModifiedByField
      | AutoNumberField,
    generatedRule: GeneratedColumnRule
  ): ReadonlyArray<ISchemaRule> {
    const columnRule = new ColumnExistsRule(field);
    const generatedMetaRule = new GeneratedColumnMetaRule(field, generatedRule, columnRule);
    const rules: ISchemaRule[] = [columnRule, generatedMetaRule];

    if (columnRule.shouldHaveNotNull()) {
      rules.push(new NotNullConstraintRule(field, generatedMetaRule));
    }

    if (columnRule.shouldHaveUnique()) {
      rules.push(new ColumnUniqueConstraintRule(field, generatedMetaRule));
    }

    return rules;
  }

  private createGeneratedColumnAwareRules(
    field:
      | CreatedTimeField
      | LastModifiedTimeField
      | CreatedByField
      | LastModifiedByField
      | AutoNumberField,
    generatedRule: GeneratedColumnRule
  ): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return field
      .isPersistedAsGeneratedColumn()
      .map((shouldGenerate) =>
        shouldGenerate
          ? [generatedRule]
          : this.createStoredGeneratedColumnRules(field, generatedRule)
      );
  }

  visitSingleLineTextField(
    field: SingleLineTextField
  ): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok(ColumnExistsRule.createRulesFromField(field));
  }

  visitLongTextField(field: LongTextField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok(ColumnExistsRule.createRulesFromField(field));
  }

  visitNumberField(field: NumberField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok(ColumnExistsRule.createRulesFromField(field));
  }

  visitRatingField(field: RatingField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok(ColumnExistsRule.createRulesFromField(field));
  }

  visitFormulaField(field: FormulaField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    const rules: ISchemaRule[] = [...ColumnExistsRule.createRulesFromField(field)];

    const dependencies =
      field.dependencies().length > 0
        ? field.dependencies()
        : field.expression().getReferencedFieldIds().unwrapOr([]);
    if (dependencies.length > 0) {
      rules.push(
        ReferenceRule.multiple(
          field,
          dependencies.map((d) => d.toString()),
          { fieldType: 'formula' }
        )
      );
    }

    return ok(rules);
  }

  visitRollupField(field: RollupField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    const linkFieldId = field.linkFieldId().toString();
    const lookupFieldId = field.lookupFieldId().toString();
    const condition = field.config().condition();
    const conditionFieldIds = condition?.referencedFieldIds().map((id) => id.toString()) ?? [];
    const sortFieldId = condition?.sort()?.fieldId().toString();
    const allFromFieldIds = Array.from(
      new Set([
        linkFieldId,
        lookupFieldId,
        ...conditionFieldIds,
        ...(sortFieldId ? [sortFieldId] : []),
      ])
    );

    return ok([
      ...ColumnExistsRule.createRulesFromField(field),
      ReferenceRule.multiple(field, allFromFieldIds, { fieldType: 'rollup' }),
    ]);
  }

  visitSingleSelectField(
    field: SingleSelectField
  ): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok([...ColumnExistsRule.createRulesFromField(field), new SelectOptionsMetaRule(field)]);
  }

  visitMultipleSelectField(
    field: MultipleSelectField
  ): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok([...ColumnExistsRule.createRulesFromField(field), new SelectOptionsMetaRule(field)]);
  }

  visitCheckboxField(field: CheckboxField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok(ColumnExistsRule.createRulesFromField(field));
  }

  visitAttachmentField(field: AttachmentField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok(ColumnExistsRule.createRulesFromField(field));
  }

  visitDateField(field: DateField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok(ColumnExistsRule.createRulesFromField(field));
  }

  visitCreatedTimeField(field: CreatedTimeField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return this.createGeneratedColumnAwareRules(field, GeneratedColumnRule.forCreatedTime(field));
  }

  visitLastModifiedTimeField(
    field: LastModifiedTimeField
  ): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return this.createGeneratedColumnAwareRules(
      field,
      GeneratedColumnRule.forLastModifiedTime(field)
    );
  }

  visitUserField(field: UserField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok(ColumnExistsRule.createRulesFromField(field));
  }

  visitCreatedByField(field: CreatedByField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return this.createGeneratedColumnAwareRules(field, GeneratedColumnRule.forCreatedBy(field));
  }

  visitLastModifiedByField(
    field: LastModifiedByField
  ): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return this.createGeneratedColumnAwareRules(
      field,
      GeneratedColumnRule.forLastModifiedBy(field)
    );
  }

  visitAutoNumberField(field: AutoNumberField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return this.createGeneratedColumnAwareRules(field, GeneratedColumnRule.forAutoNumber(field));
  }

  visitButtonField(field: ButtonField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    return ok(ColumnExistsRule.createRulesFromField(field));
  }

  visitLinkField(field: LinkField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    const ctx = this.ctx;
    return safeTry<ReadonlyArray<ISchemaRule>, DomainError>(function* () {
      const rules: ISchemaRule[] = [];

      const relationship = field.relationship().toString() as 'manyMany' | 'oneMany' | 'oneOne';
      const isOneWay = field.isOneWay();
      const relationshipType = isOneWay ? 'oneWay' : 'twoWay';

      // 1. Link value column (JSONB for storing display values)
      rules.push(LinkValueColumnRule.forField(field, relationshipType));

      // 2. Reference for the lookup field
      rules.push(
        ReferenceRule.single(field, field.lookupFieldId().toString(), { fieldType: 'link' })
      );

      const storageOverride = ctx.linkStorageOverrides?.get(field.id().toString());
      const fkHostTableResult = storageOverride
        ? (() => {
            const sep = storageOverride.fkHostTableName.indexOf('.');
            return ok(
              sep < 0
                ? { schema: ctx.schema, tableName: storageOverride.fkHostTableName }
                : {
                    schema: storageOverride.fkHostTableName.slice(0, sep),
                    tableName: storageOverride.fkHostTableName.slice(sep + 1),
                  }
            );
          })()
        : field.fkHostTableName().split({ defaultSchema: ctx.schema });
      const fkHostTable = yield* fkHostTableResult;
      const foreignTableId = field.foreignTableId().toString();
      const baseId = field.baseId();
      const foreignTable: TableIdentifier = {
        schema: baseId ? baseId.toString() : ctx.schema,
        tableName: foreignTableId,
      };
      const resolvedForeignTable = ctx.tableLocationsById?.get(foreignTableId) ?? foreignTable;
      const resolvedForeignTableMetaId = ctx.tableLocationsById?.has(foreignTableId)
        ? undefined
        : foreignTableId;
      const currentTable: TableIdentifier = { schema: ctx.schema, tableName: ctx.tableName };

      if (relationship === 'manyMany' || (relationship === 'oneMany' && isOneWay)) {
        // ManyMany or OneWay OneMany: create junction table
        const selfKeyName = storageOverride?.selfKeyName ?? (yield* field.selfKeyNameString());
        const foreignKeyName =
          storageOverride?.foreignKeyName ?? (yield* field.foreignKeyNameString());
        const hasOrderColumn = field.hasOrderColumn();
        const orderColumnName = hasOrderColumn ? yield* field.orderColumnName() : undefined;

        const junctionConfig: JunctionTableConfig = {
          junctionTable: fkHostTable,
          selfKeyName,
          foreignKeyName,
          orderColumnName,
          sourceTable: currentTable,
          foreignTable: resolvedForeignTable,
          foreignTableMetaId: resolvedForeignTableMetaId,
        };

        // Use the static factory method to create all junction table rules
        const junctionRules = JunctionTableExistsRule.createRulesFromField(field, junctionConfig);
        rules.push(...junctionRules);

        if (hasOrderColumn) {
          // Field metadata (depends on junction table)
          const junctionTableRuleId = `junction_table:${field.id().toString()}`;
          rules.push(FieldMetaRule.forOrderColumn(field, { dependsOnRuleId: junctionTableRuleId }));
        }
      } else {
        // OneOne or regular OneMany: add FK columns to the host table.
        const keyName =
          relationship === 'oneMany'
            ? yield* field.selfKeyNameString()
            : yield* field.foreignKeyNameString();

        // The non-hosting side of a two-way OneOne link has keyName `__id`:
        // it references the record id column and owns no physical FK column.
        // The FK column, its unique index, the FK constraint, and the order
        // column on fkHostTable are all managed by the hosting counterpart's
        // rules. Emitting them for this side too would create a bogus self-FK
        // (`fk___id`: __id REFERENCES __id) and unique index at creation, and
        // DROP the `__id` column itself when this side is deleted.
        if (keyName !== '__id') {
          const hasOrderColumn = field.hasOrderColumn();
          const referencedTable = relationship === 'oneMany' ? currentTable : resolvedForeignTable;
          const referencedTableName = relationship === 'oneMany' ? ctx.tableName : foreignTableId;

          const fkColumnRule = FkColumnRule.forField(
            field,
            keyName,
            referencedTableName,
            fkHostTable
          );
          rules.push(fkColumnRule);

          const indexRule =
            relationship === 'oneOne'
              ? UniqueIndexRule.forFkColumn(field, keyName, fkColumnRule, 'one-to-one', fkHostTable)
              : IndexRule.forFkColumn(field, keyName, fkColumnRule, fkHostTable);
          rules.push(indexRule);

          // Only the side whose own FK column stores the link value may derive the
          // action from its notNull: RESTRICT protects deleting the referenced row,
          // which is meaningless for the oneMany side (deleting the link holder).
          // That side shares the physical constraint with a hosting counterpart and
          // must not flip it.
          const onDelete: 'RESTRICT' | 'SET NULL' =
            relationship !== 'oneMany' && field.notNull().toBoolean() ? 'RESTRICT' : 'SET NULL';

          // FK constraint
          rules.push(
            ForeignKeyRule.forField(
              field,
              keyName,
              referencedTable,
              fkColumnRule,
              referencedTableName,
              onDelete,
              fkHostTable,
              relationship === 'oneMany' ? undefined : resolvedForeignTableMetaId
            )
          );

          if (hasOrderColumn) {
            const orderColumnName = yield* field.orderColumnName();
            const orderRule = OrderColumnRule.forField(
              field,
              orderColumnName,
              fkHostTable,
              fkColumnRule
            );
            rules.push(orderRule);

            // Field meta (depends on order column)
            rules.push(FieldMetaRule.forOrderColumn(field, { dependsOnRuleId: orderRule.id }));
          }
        }
      }

      // Symmetric field validation for two-way links
      const symmetricRule = LinkSymmetricFieldRule.forField(field);
      if (symmetricRule) {
        rules.push(symmetricRule);
      }

      const sharedJunctionRule = LinkManyManySharedJunctionRule.forField(field);
      if (sharedJunctionRule) {
        rules.push(sharedJunctionRule);
      }

      return ok(rules);
    });
  }

  override visitLookupField(field: LookupField): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    // Lookup fields are computed fields that need their own column + references
    const linkFieldId = field.linkFieldId().toString();
    const lookupFieldId = field.lookupFieldId().toString();
    const referenceRules: ISchemaRule[] = [
      ReferenceRule.single(field, lookupFieldId, { fieldType: 'lookup' }),
    ];

    if (linkFieldId !== lookupFieldId) {
      referenceRules.push(
        ReferenceRule.single(field, linkFieldId, { fieldType: 'lookup-link', required: false })
      );
    }

    return ok([...ColumnExistsRule.createRulesFromField(field), ...referenceRules]);
  }

  visitConditionalRollupField(
    field: ConditionalRollupField
  ): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    // ConditionalRollup fields are computed fields that aggregate values from a foreign table
    // based on a condition. Unlike regular RollupField, they don't have a linkFieldId.
    // They reference the lookupFieldId and all field IDs used in the condition (filter/sort).
    const lookupFieldId = field.lookupFieldId().toString();
    const condition = field.config().condition();
    const conditionFieldIds = condition.referencedFieldIds().map((id) => id.toString());
    const sortFieldId = condition.sort()?.fieldId().toString();
    const allFromFieldIds = Array.from(
      new Set([lookupFieldId, ...conditionFieldIds, ...(sortFieldId ? [sortFieldId] : [])])
    );

    return ok([
      ...ColumnExistsRule.createRulesFromField(field),
      ReferenceRule.multiple(field, allFromFieldIds, {
        fieldType: 'conditionalRollup',
        required: false,
      }),
      ...this.createConditionalMatchIndexRules(field, field.foreignTableId().toString(), condition),
    ]);
  }

  visitConditionalLookupField(
    field: ConditionalLookupField
  ): Result<ReadonlyArray<ISchemaRule>, DomainError> {
    // ConditionalLookup fields are computed fields that lookup values from a foreign table
    // based on a condition. Unlike regular LookupField, they don't have a linkFieldId.
    // They reference the lookupFieldId and all field IDs used in the condition (filter/sort).
    const lookupFieldId = field.lookupFieldId().toString();
    const condition = field.conditionalLookupOptions().condition();
    const conditionFieldIds = condition.referencedFieldIds().map((id) => id.toString());
    const sortFieldId = condition.sort()?.fieldId().toString();
    const allFromFieldIds = Array.from(
      new Set([lookupFieldId, ...conditionFieldIds, ...(sortFieldId ? [sortFieldId] : [])])
    );

    return ok([
      ...ColumnExistsRule.createRulesFromField(field),
      ReferenceRule.multiple(field, allFromFieldIds, {
        fieldType: 'conditionalLookup',
        required: false,
      }),
      ...this.createConditionalMatchIndexRules(field, field.foreignTableId().toString(), condition),
    ]);
  }

  /**
   * Field-reference equality items in a conditional field's filter act as
   * per-host-row join keys against the foreign table; index those foreign
   * match columns so condition evaluation does not seq-scan the foreign
   * table once per dirty host row (T6826).
   */
  private createConditionalMatchIndexRules(
    field: ConditionalLookupField | ConditionalRollupField,
    foreignTableId: string,
    condition: { fieldReferenceMatchFieldIds(): ReadonlyArray<{ toString(): string }> }
  ): ReadonlyArray<ISchemaRule> {
    const resolvedForeignTable = this.ctx.tableLocationsById?.get(foreignTableId);
    return condition
      .fieldReferenceMatchFieldIds()
      .map((matchFieldId) =>
        ConditionalMatchIndexRule.forMatchColumn(
          field,
          matchFieldId.toString(),
          foreignTableId,
          resolvedForeignTable
        )
      );
  }
}

/**
 * Creates schema rules for a field based on its type.
 */
export const createFieldSchemaRules = (
  field: Field,
  ctx: FieldSchemaRulesContext
): Result<ReadonlyArray<ISchemaRule>, DomainError> => {
  const visitor = new FieldSchemaRulesVisitor(ctx);
  return field.accept(visitor);
};
