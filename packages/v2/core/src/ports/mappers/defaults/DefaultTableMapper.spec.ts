import { describe, expect, it } from 'vitest';

import { BaseId } from '../../../domain/base/BaseId';
import { FieldId } from '../../../domain/table/fields/FieldId';
import { FieldName } from '../../../domain/table/fields/FieldName';
import { FieldVersion } from '../../../domain/table/fields/FieldVersion';
import { AttachmentField } from '../../../domain/table/fields/types/AttachmentField';
import { AttachmentPublicAccess } from '../../../domain/table/fields/types/AttachmentPublicAccess';
import { ButtonConfirm } from '../../../domain/table/fields/types/ButtonConfirm';
import { ButtonField } from '../../../domain/table/fields/types/ButtonField';
import { ButtonLabel } from '../../../domain/table/fields/types/ButtonLabel';
import { ButtonMaxCount } from '../../../domain/table/fields/types/ButtonMaxCount';
import { ButtonResetCount } from '../../../domain/table/fields/types/ButtonResetCount';
import { ButtonWorkflow } from '../../../domain/table/fields/types/ButtonWorkflow';
import { CellValueMultiplicity } from '../../../domain/table/fields/types/CellValueMultiplicity';
import { CellValueType } from '../../../domain/table/fields/types/CellValueType';
import { CheckboxField } from '../../../domain/table/fields/types/CheckboxField';
import { ConditionalLookupField } from '../../../domain/table/fields/types/ConditionalLookupField';
import { ConditionalLookupOptions } from '../../../domain/table/fields/types/ConditionalLookupOptions';
import { ConditionalRollupField } from '../../../domain/table/fields/types/ConditionalRollupField';
import { DateDefaultValue } from '../../../domain/table/fields/types/DateDefaultValue';
import { DateField } from '../../../domain/table/fields/types/DateField';
import { DateTimeFormatting } from '../../../domain/table/fields/types/DateTimeFormatting';
import { FieldColor } from '../../../domain/table/fields/types/FieldColor';
import { FormulaExpression } from '../../../domain/table/fields/types/FormulaExpression';
import { FormulaField } from '../../../domain/table/fields/types/FormulaField';
import { LinkFieldConfig } from '../../../domain/table/fields/types/LinkFieldConfig';
import { LinkRelationship } from '../../../domain/table/fields/types/LinkRelationship';
import { LongTextField } from '../../../domain/table/fields/types/LongTextField';
import { LookupField } from '../../../domain/table/fields/types/LookupField';
import { LookupOptions } from '../../../domain/table/fields/types/LookupOptions';
import { MultipleSelectField } from '../../../domain/table/fields/types/MultipleSelectField';
import { NumberDefaultValue } from '../../../domain/table/fields/types/NumberDefaultValue';
import { NumberField } from '../../../domain/table/fields/types/NumberField';
import { NumberFormatting } from '../../../domain/table/fields/types/NumberFormatting';
import { RatingColor } from '../../../domain/table/fields/types/RatingColor';
import { RatingField } from '../../../domain/table/fields/types/RatingField';
import { RatingIcon } from '../../../domain/table/fields/types/RatingIcon';
import { RatingMax } from '../../../domain/table/fields/types/RatingMax';
import { SelectAutoNewOptions } from '../../../domain/table/fields/types/SelectAutoNewOptions';
import { SelectDefaultValue } from '../../../domain/table/fields/types/SelectDefaultValue';
import { SelectOption } from '../../../domain/table/fields/types/SelectOption';
import { SingleLineTextField } from '../../../domain/table/fields/types/SingleLineTextField';
import { SingleLineTextShowAs } from '../../../domain/table/fields/types/SingleLineTextShowAs';
import { SingleSelectField } from '../../../domain/table/fields/types/SingleSelectField';
import { TextDefaultValue } from '../../../domain/table/fields/types/TextDefaultValue';
import { TimeZone } from '../../../domain/table/fields/types/TimeZone';
import { UserDefaultValue } from '../../../domain/table/fields/types/UserDefaultValue';
import { UserField } from '../../../domain/table/fields/types/UserField';
import { UserMultiplicity } from '../../../domain/table/fields/types/UserMultiplicity';
import { UserNotification } from '../../../domain/table/fields/types/UserNotification';
import type { ITableReadModel } from '../../../domain/table/ITableReadModel';
import { UpdateFormulaExpressionSpec } from '../../../domain/table/specs/field-updates/UpdateFormulaExpressionSpec';
import { Table } from '../../../domain/table/Table';
import { TableId } from '../../../domain/table/TableId';
import { TableName } from '../../../domain/table/TableName';
import { CalendarView } from '../../../domain/table/views/types/CalendarView';
import { FormView } from '../../../domain/table/views/types/FormView';
import { GalleryView } from '../../../domain/table/views/types/GalleryView';
import { GridView } from '../../../domain/table/views/types/GridView';
import { KanbanView } from '../../../domain/table/views/types/KanbanView';
import { PluginView } from '../../../domain/table/views/types/PluginView';
import { ViewAuditMetadata } from '../../../domain/table/views/ViewAuditMetadata';
import { ViewColumnMeta } from '../../../domain/table/views/ViewColumnMeta';
import { ViewId } from '../../../domain/table/views/ViewId';
import { ViewName } from '../../../domain/table/views/ViewName';
import { ViewQueryDefaults } from '../../../domain/table/views/ViewQueryDefaults';
import { ViewVersion } from '../../../domain/table/views/ViewVersion';
import type { ITableFieldPersistenceDTO, ITablePersistenceDTO } from '../TableMapper';
import { DefaultTableMapper } from './DefaultTableMapper';

const createFieldId = (seed: string) => FieldId.create(`fld${seed.repeat(16)}`);
const createViewId = (seed: string) => ViewId.create(`viw${seed.repeat(16)}`);

const buildTable = () => {
  const baseId = BaseId.create(`bse${'a'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'a'.repeat(16)}`)._unsafeUnwrap();
  const name = TableName.create('Mapper')._unsafeUnwrap();

  const fieldIds = [
    createFieldId('a'),
    createFieldId('b'),
    createFieldId('c'),
    createFieldId('d'),
    createFieldId('e'),
    createFieldId('f'),
    createFieldId('g'),
    createFieldId('h'),
    createFieldId('i'),
    createFieldId('j'),
    createFieldId('k'),
  ];
  const fieldNames = [
    FieldName.create('Title'),
    FieldName.create('Description'),
    FieldName.create('Amount'),
    FieldName.create('Rating'),
    FieldName.create('Status'),
    FieldName.create('Tags'),
    FieldName.create('Done'),
    FieldName.create('Files'),
    FieldName.create('Due'),
    FieldName.create('Owner'),
    FieldName.create('Action'),
  ];
  const [
    titleId,
    descriptionId,
    amountId,
    ratingId,
    statusId,
    tagsId,
    doneId,
    filesId,
    dueId,
    ownerId,
    actionId,
  ] = fieldIds.map((f) => f._unsafeUnwrap());

  const [
    titleName,
    descriptionName,
    amountName,
    ratingName,
    statusName,
    tagsName,
    doneName,
    filesName,
    dueName,
    ownerName,
    actionName,
  ] = fieldNames.map((f) => f._unsafeUnwrap());

  const showAs = SingleLineTextShowAs.create({ type: 'email' })._unsafeUnwrap();
  const textDefault = TextDefaultValue.create('hello')._unsafeUnwrap();
  const formatting = NumberFormatting.create({
    type: 'currency',
    precision: 2,
    symbol: '$',
  })._unsafeUnwrap();
  const numberDefault = NumberDefaultValue.create(10)._unsafeUnwrap();
  const ratingMax = RatingMax.create(5)._unsafeUnwrap();
  const ratingIcon = RatingIcon.create('star')._unsafeUnwrap();
  const ratingColor = RatingColor.create('yellowBright')._unsafeUnwrap();
  const optionTodo = SelectOption.create({ name: 'Todo', color: 'blue' })._unsafeUnwrap();
  const optionDone = SelectOption.create({ name: 'Done', color: 'green' })._unsafeUnwrap();
  const selectDefault = SelectDefaultValue.create('Todo')._unsafeUnwrap();
  const selectPrevent = SelectAutoNewOptions.prevent();
  const dateFormatting = DateTimeFormatting.create({
    date: 'YYYY-MM-DD',
    time: 'HH:mm',
    timeZone: 'utc',
  })._unsafeUnwrap();
  const dateDefault = DateDefaultValue.create('now')._unsafeUnwrap();
  const userMultiplicity = UserMultiplicity.create(true)._unsafeUnwrap();
  const userNotification = UserNotification.create(false)._unsafeUnwrap();
  const userDefault = UserDefaultValue.create(['me'])._unsafeUnwrap();
  const buttonLabel = ButtonLabel.create('Run')._unsafeUnwrap();
  const buttonColor = FieldColor.create('teal')._unsafeUnwrap();
  const buttonMax = ButtonMaxCount.create(3)._unsafeUnwrap();
  const buttonReset = ButtonResetCount.create(true)._unsafeUnwrap();
  const buttonWorkflow = ButtonWorkflow.create({
    id: `wfl${'a'.repeat(16)}`,
    name: 'Deploy',
    isActive: true,
  })._unsafeUnwrap();
  const buttonConfirm = ButtonConfirm.create({
    title: 'Confirm deploy',
    description: 'Ship this change?',
    confirmText: 'Deploy',
  })._unsafeUnwrap();

  const fields = [
    SingleLineTextField.create({
      id: titleId,
      name: titleName,
      showAs,
    })._unsafeUnwrap(),

    LongTextField.create({
      id: descriptionId,
      name: descriptionName,
      defaultValue: textDefault,
    })._unsafeUnwrap(),

    NumberField.create({
      id: amountId,
      name: amountName,
      formatting,
      defaultValue: numberDefault,
    })._unsafeUnwrap(),

    RatingField.create({
      id: ratingId,
      name: ratingName,
      max: ratingMax,
      icon: ratingIcon,
      color: ratingColor,
    })._unsafeUnwrap(),

    SingleSelectField.create({
      id: statusId,
      name: statusName,
      options: [optionTodo, optionDone],
      defaultValue: selectDefault,
    })._unsafeUnwrap(),

    MultipleSelectField.create({
      id: tagsId,
      name: tagsName,
      options: [optionTodo, optionDone],
      preventAutoNewOptions: selectPrevent,
    })._unsafeUnwrap(),
    CheckboxField.create({ id: doneId, name: doneName })._unsafeUnwrap(),
    AttachmentField.create({
      id: filesId,
      name: filesName,
      isPublic: AttachmentPublicAccess.enabled(),
    })._unsafeUnwrap(),

    DateField.create({
      id: dueId,
      name: dueName,
      formatting: dateFormatting,
      defaultValue: dateDefault,
    })._unsafeUnwrap(),

    UserField.create({
      id: ownerId,
      name: ownerName,
      isMultiple: userMultiplicity,
      shouldNotify: userNotification,
      defaultValue: userDefault,
    })._unsafeUnwrap(),

    ButtonField.create({
      id: actionId,
      name: actionName,
      label: buttonLabel,
      color: buttonColor,
      maxCount: buttonMax,
      resetCount: buttonReset,
      workflow: buttonWorkflow,
      confirm: buttonConfirm,
    })._unsafeUnwrap(),
  ];

  const views = [
    GridView.create({
      id: createViewId('a')._unsafeUnwrap(),
      name: ViewName.create('Grid')._unsafeUnwrap(),
    })._unsafeUnwrap(),

    KanbanView.create({
      id: createViewId('b')._unsafeUnwrap(),
      name: ViewName.create('Kanban')._unsafeUnwrap(),
    })._unsafeUnwrap(),

    GalleryView.create({
      id: createViewId('c')._unsafeUnwrap(),
      name: ViewName.create('Gallery')._unsafeUnwrap(),
    })._unsafeUnwrap(),

    CalendarView.create({
      id: createViewId('d')._unsafeUnwrap(),
      name: ViewName.create('Calendar')._unsafeUnwrap(),
    })._unsafeUnwrap(),

    FormView.create({
      id: createViewId('e')._unsafeUnwrap(),
      name: ViewName.create('Form')._unsafeUnwrap(),
    })._unsafeUnwrap(),

    PluginView.create({
      id: createViewId('f')._unsafeUnwrap(),
      name: ViewName.create('Plugin')._unsafeUnwrap(),
    })._unsafeUnwrap(),
  ];

  views.forEach((view) => {
    const columnMeta = ViewColumnMeta.forView({
      viewType: view.type(),
      fields,
      primaryFieldId: titleId,
    })._unsafeUnwrap();
    view.setColumnMeta(columnMeta)._unsafeUnwrap();
    view.setQueryDefaults(ViewQueryDefaults.empty())._unsafeUnwrap();
  });

  views[0]?.setOptions({ rowHeight: 'tall' })._unsafeUnwrap();
  views[1]?.setOptions({ stackFieldId: titleId.toString() })._unsafeUnwrap();
  views[2]?.setOptions({ coverFieldId: filesId.toString() })._unsafeUnwrap();
  views[3]
    ?.setOptions({
      startDateFieldId: dueId.toString(),
      endDateFieldId: dueId.toString(),
    })
    ._unsafeUnwrap();
  views[4]?.setOptions({ submitText: 'Send' })._unsafeUnwrap();
  views[5]
    ?.setOptions({
      pluginId: 'plg-sheet',
      pluginInstallId: 'pli-sheet',
      pluginLogo: 'logos/sheet.png',
    })
    ._unsafeUnwrap();

  return Table.rehydrate({
    id: tableId,
    baseId,
    name,
    fields,
    views,
    primaryFieldId: titleId,
  })._unsafeUnwrap();
};

const buildFormulaTable = () => {
  const baseId = BaseId.create(`bse${'f'.repeat(16)}`)._unsafeUnwrap();
  const tableId = TableId.create(`tbl${'f'.repeat(16)}`)._unsafeUnwrap();
  const name = TableName.create('Formula')._unsafeUnwrap();
  const fieldId = FieldId.create(`fld${'f'.repeat(16)}`)._unsafeUnwrap();
  const fieldName = FieldName.create('Total')._unsafeUnwrap();
  const expression = FormulaExpression.create('1')._unsafeUnwrap();
  const field = FormulaField.create({
    id: fieldId,
    name: fieldName,
    expression,
  })._unsafeUnwrap();
  field.setResultType(CellValueType.number(), CellValueMultiplicity.single())._unsafeUnwrap();

  const viewId = ViewId.create(`viw${'f'.repeat(16)}`)._unsafeUnwrap();
  const viewName = ViewName.create('Grid')._unsafeUnwrap();
  const view = GridView.create({ id: viewId, name: viewName })._unsafeUnwrap();
  const columnMeta = ViewColumnMeta.forView({
    viewType: view.type(),
    fields: [field],
    primaryFieldId: fieldId,
  })._unsafeUnwrap();
  view.setColumnMeta(columnMeta)._unsafeUnwrap();
  view.setQueryDefaults(ViewQueryDefaults.empty())._unsafeUnwrap();

  return Table.rehydrate({
    id: tableId,
    baseId,
    name,
    fields: [field],
    views: [view],
    primaryFieldId: fieldId,
  })._unsafeUnwrap();
};

describe('DefaultTableMapper', () => {
  it('defaults legacy DTOs to disabled actor storage', () => {
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(buildTable())._unsafeUnwrap();
    delete dto.actorStorageVersion;

    const table = mapper.toDomain(dto)._unsafeUnwrap();
    expect(table.actorStorageVersion()).toBe(0);
    const readModel: ITableReadModel = table;
    expect(readModel.actorStorageVersion()).toBe(0);
    expect(mapper.toDTO(table)._unsafeUnwrap().actorStorageVersion).toBe(0);
  });

  it('preserves confirmed actor storage through DTOs and same-table copies', () => {
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(buildTable())._unsafeUnwrap();
    const table = mapper.toDomain({ ...dto, actorStorageVersion: 1 })._unsafeUnwrap();

    expect(table.actorStorageVersion()).toBe(1);
    expect(mapper.toDTO(table)._unsafeUnwrap().actorStorageVersion).toBe(1);
    expect(table.clone(mapper)._unsafeUnwrap().actorStorageVersion()).toBe(1);
    expect(
      table
        .rename(TableName.create('Renamed table')._unsafeUnwrap())
        ._unsafeUnwrap()
        .actorStorageVersion()
    ).toBe(1);
    expect(
      table
        .updateProperties({ description: 'New description' })
        ._unsafeUnwrap()
        .actorStorageVersion()
    ).toBe(1);
    expect(
      table
        .renameView(table.views()[0]!.id(), ViewName.create('Renamed grid')._unsafeUnwrap())
        ._unsafeUnwrap()
        .updateResult.table.actorStorageVersion()
    ).toBe(1);
    expect(
      table
        .updateViewDescription(table.views()[0]!.id(), 'Description')
        ._unsafeUnwrap()
        .updateResult.table.actorStorageVersion()
    ).toBe(1);
    expect(
      table
        .updateViewLocked(table.views()[0]!.id(), true)
        ._unsafeUnwrap()
        .updateResult.table.actorStorageVersion()
    ).toBe(1);
    expect(
      table
        .updateFieldName(table.primaryFieldId(), FieldName.create('Renamed title')._unsafeUnwrap())
        ._unsafeUnwrap()
        .actorStorageVersion()
    ).toBe(1);
    expect(
      table.removeField(table.getFields()[1]!.id())._unsafeUnwrap().actorStorageVersion()
    ).toBe(1);
    expect(table.removeView(table.views()[1]!.id())._unsafeUnwrap().actorStorageVersion()).toBe(1);
    expect(table.actorStorageVersion()).toBe(1);
  });

  it.each([-1, 2, 0.5, Number.NaN])('rejects unsupported actor storage version %s', (version) => {
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(buildTable())._unsafeUnwrap();

    expect(mapper.toDomain({ ...dto, actorStorageVersion: version }).isErr()).toBe(true);
  });

  it('does not inherit confirmed storage capability when duplicating a table', () => {
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(buildTable())._unsafeUnwrap();
    const source = mapper.toDomain({ ...dto, actorStorageVersion: 1 })._unsafeUnwrap();

    const duplicate = source
      .duplicate({
        mapper,
        newName: TableName.create('Duplicate')._unsafeUnwrap(),
      })
      ._unsafeUnwrap().table;

    expect(source.actorStorageVersion()).toBe(1);
    expect(duplicate.actorStorageVersion()).toBe(0);
    expect(duplicate.id().equals(source.id())).toBe(false);
  });

  it('round-trips table description and icon', () => {
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(buildTable())._unsafeUnwrap();
    const table = mapper
      .toDomain({
        ...dto,
        description: 'Projects tracked by the team',
        icon: '📊',
      })
      ._unsafeUnwrap();

    expect(table.description()).toBe('Projects tracked by the team');
    expect(table.icon()).toBe('📊');
    expect(mapper.toDTO(table)._unsafeUnwrap()).toMatchObject({
      description: 'Projects tracked by the team',
      icon: '📊',
    });
  });

  it('maps tables to persistence dto and back', () => {
    const table = buildTable();
    if (!table) return;

    const mapper = new DefaultTableMapper();
    const dtoResult = mapper.toDTO(table);
    dtoResult._unsafeUnwrap();

    const dto = { ...dtoResult._unsafeUnwrap() };
    dto.dbTableName = 'db_table';
    dto.fields = dto.fields.map((field, index) =>
      index === 0 ? { ...field, dbFieldName: 'db_field' } : field
    );

    const domainResult = mapper.toDomain(dto);
    domainResult._unsafeUnwrap();

    const mapped = domainResult._unsafeUnwrap();
    expect(mapped.baseId().equals(table.baseId())).toBe(true);
    expect(mapped.name().equals(table.name())).toBe(true);
    expect(mapped.getFields().length).toBe(table.getFields().length);
    expect(mapped.views().length).toBe(table.views().length);
    expect(mapped.views()[0]?.options()).toEqual(table.views()[0]?.options());
    expect(mapped.views()[5]?.options()).toEqual(table.views()[5]?.options());
    const mappedButton = mapped
      .getFields()
      .find((field) => field.name().toString() === 'Action') as ButtonField | undefined;
    const originalButton = table
      .getFields()
      .find((field) => field.name().toString() === 'Action') as ButtonField | undefined;
    expect(mappedButton?.confirm()?.toDto()).toEqual(originalButton?.confirm()?.toDto());
    const filesFieldId = table
      .getFields()
      .find((field) => field instanceof AttachmentField)
      ?.id()
      .toString();
    expect(dto.fields.find((field) => field.id === filesFieldId)?.options).toEqual({
      isPublic: true,
    });
    const mappedFiles = mapped
      .getFields()
      .find((field): field is AttachmentField => field instanceof AttachmentField);
    expect(mappedFiles?.publicAccess().toBoolean()).toBe(true);
    mapped.dbTableName()._unsafeUnwrap();

    const fieldDbNameResult = mapped.getFields()[0]?.dbFieldName();
    fieldDbNameResult?._unsafeUnwrap();
  });

  it('round-trips a lossless source filter separately from its canonical form', () => {
    const table = buildTable();
    if (!table) return;
    const canonicalFilter = {
      fieldId: `fld${'a'.repeat(16)}`,
      operator: 'isAnyOf' as const,
      value: ['alpha'],
    };
    const sourceFilter = {
      conjunction: 'and',
      filterSet: [
        {
          fieldId: canonicalFilter.fieldId,
          operator: 'IN',
          isSymbol: true,
          value: 'alpha',
        },
      ],
    };

    const mapper = new DefaultTableMapper();
    const originalDto = mapper.toDTO(table)._unsafeUnwrap();
    const dto = {
      ...originalDto,
      views: originalDto.views.map((view, index) =>
        index === 0
          ? {
              ...view,
              query: { filter: canonicalFilter },
              sourceFilter,
            }
          : view
      ),
    };
    expect(dto.views[0]?.sourceFilter).toEqual(sourceFilter);

    const mappedResult = mapper.toDomain(dto);
    expect(
      mappedResult.isOk(),
      mappedResult.isErr() ? JSON.stringify(mappedResult.error) : undefined
    ).toBe(true);
    const mapped = mappedResult._unsafeUnwrap();
    const mappedDefaults = mapped.views()[0]!.queryDefaults()._unsafeUnwrap();
    expect(mappedDefaults.filter()).toEqual({
      conjunction: 'and',
      items: [canonicalFilter],
    });
    expect(mappedDefaults.sourceFilter()).toEqual(sourceFilter);
  });

  it('round-trips read-only metadata on View child entities', () => {
    const table = buildTable();
    const metadata = {
      createdBy: 'creator',
      createdTime: '2026-07-27T00:00:00.000Z',
      lastModifiedBy: 'editor',
      lastModifiedTime: '2026-07-27T01:00:00.000Z',
    };
    table.views()[0].setAuditMetadata(ViewAuditMetadata.rehydrate(metadata)._unsafeUnwrap());
    table.views()[0].setVersion(ViewVersion.rehydrate(7)._unsafeUnwrap());
    const mapper = new DefaultTableMapper();

    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const mapped = mapper.toDomain(dto)._unsafeUnwrap();

    expect(dto.views[0]).toMatchObject(metadata);
    expect(dto.views[0]?.version).toBe(7);
    expect(mapped.views()[0].auditMetadata()._unsafeUnwrap().toDto()).toEqual(metadata);
    expect(mapped.views()[0].version()._unsafeUnwrap().toNumber()).toBe(7);
  });

  it('round-trips persisted version on Field child entities', () => {
    const table = buildTable();
    const field = table.getFields()[0]!;
    field.setVersion(FieldVersion.rehydrate(9)._unsafeUnwrap())._unsafeUnwrap();
    const mapper = new DefaultTableMapper();

    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const mapped = mapper.toDomain(dto)._unsafeUnwrap();

    expect(dto.fields[0]?.version).toBe(9);
    expect(mapped.getFields()[0]!.version()._unsafeUnwrap().toNumber()).toBe(9);
  });

  it('maps a single View without serializing sibling fields', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const view = table.views()[0]!;

    const viewDto = mapper.toViewDTO(view)._unsafeUnwrap();
    const tableDto = mapper.toDTO(table)._unsafeUnwrap();

    expect(viewDto).toEqual(tableDto.views[0]);
    expect(viewDto.id).toBe(view.id().toString());
  });

  it('deduplicates select choices by name when rehydrating persistence dto', () => {
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(buildTable())._unsafeUnwrap();

    const withDuplicateSelectChoices = {
      ...dto,
      fields: dto.fields.map((field) => {
        if (field.type === 'singleSelect') {
          return {
            ...field,
            options: {
              ...field.options,
              choices: [
                ...field.options.choices,
                { id: `cho${'c'.repeat(16)}`, name: 'Todo', color: 'red' },
                { id: `cho${'e'.repeat(16)}`, name: ' Todo ', color: 'blue' },
              ],
            },
          };
        }

        if (field.type === 'multipleSelect') {
          return {
            ...field,
            options: {
              ...field.options,
              choices: [
                ...field.options.choices,
                { id: `cho${'d'.repeat(16)}`, name: 'Done', color: 'yellow' },
              ],
            },
          };
        }

        return field;
      }),
    };

    const mapped = mapper.toDomain(withDuplicateSelectChoices)._unsafeUnwrap();
    const statusField = mapped.getFields().find((field) => field.name().toString() === 'Status') as
      | SingleSelectField
      | undefined;
    const tagsField = mapped.getFields().find((field) => field.name().toString() === 'Tags') as
      | MultipleSelectField
      | undefined;

    expect(statusField?.selectOptions().map((option) => option.name().toString())).toEqual([
      'Todo',
      'Done',
    ]);
    expect(tagsField?.selectOptions().map((option) => option.name().toString())).toEqual([
      'Todo',
      'Done',
    ]);
  });

  it('preserves dbTableName when mapping builder-backed tables to dto', () => {
    const baseId = BaseId.create(`bse${'z'.repeat(16)}`)._unsafeUnwrap();
    const tableId = TableId.create(`tbl${'z'.repeat(16)}`)._unsafeUnwrap();
    const primaryFieldId = FieldId.create(`fld${'z'.repeat(16)}`)._unsafeUnwrap();

    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('Persist Db Name')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(primaryFieldId)
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();
    builder.view().defaultGrid().done();

    const table = builder.build()._unsafeUnwrap();
    const expectedDbTableName = table
      .dbTableName()
      .andThen((name) => name.value())
      ._unsafeUnwrap();

    const dto = new DefaultTableMapper().toDTO(table)._unsafeUnwrap();

    expect(dto.dbTableName).toBe(expectedDbTableName);
  });

  it('marks formula fields as computed in persistence dto', () => {
    const table = buildFormulaTable();

    const mapper = new DefaultTableMapper();
    const dtoResult = mapper.toDTO(table);
    dtoResult._unsafeUnwrap();

    const formulaField = dtoResult._unsafeUnwrap().fields[0];
    expect(formulaField?.type).toBe('formula');
    expect(formulaField?.isComputed).toBe(true);
  });

  it('roundtrips enforced and future formula ownership through persistence snapshots', () => {
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(buildFormulaTable())._unsafeUnwrap();
    for (const formulaSafetyVersion of [1, 2]) {
      const restored = mapper
        .toDomain({
          ...dto,
          fields: dto.fields.map((field) =>
            field.type === 'formula'
              ? { ...field, meta: { persistedAsGeneratedColumn: true, formulaSafetyVersion } }
              : field
          ),
        })
        ._unsafeUnwrap();
      const formula = restored.getFields()[0];
      if (!(formula instanceof FormulaField)) throw new Error('Expected formula');
      expect(formula.formulaSafetyVersion()._unsafeUnwrap()).toBe(formulaSafetyVersion);
      const persisted = mapper.toDTO(restored)._unsafeUnwrap().fields[0];
      expect(persisted).toMatchObject({
        meta: { persistedAsGeneratedColumn: true, formulaSafetyVersion },
      });
    }
  });

  it('retains safety and generated storage when expression conversion clears incompatible formatting', () => {
    const mapper = new DefaultTableMapper();
    const table = buildFormulaTable();
    const formula = table.getFields()[0];
    if (!(formula instanceof FormulaField)) throw new Error('Expected formula');
    formula.enableFormulaSafety(1)._unsafeUnwrap();
    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const restored = mapper
      .toDomain({
        ...dto,
        fields: dto.fields.map((field) =>
          field.type === 'formula'
            ? {
                ...field,
                meta: { persistedAsGeneratedColumn: true, formulaSafetyVersion: 2 },
                options: {
                  ...field.options,
                  formatting: { type: 'decimal' as const, precision: 2 },
                },
              }
            : field
        ),
      })
      ._unsafeUnwrap();
    const changed = UpdateFormulaExpressionSpec.create(
      formula.id(),
      formula.expression(),
      FormulaExpression.create('"text"')._unsafeUnwrap()
    )
      .mutate(restored)
      ._unsafeUnwrap();
    const changedFormula = changed.getFields()[0];
    if (!(changedFormula instanceof FormulaField)) throw new Error('Expected formula');
    expect(changedFormula.expression().toString()).toBe('"text"');
    expect(changedFormula.formatting()).toBeUndefined();
    expect(changedFormula.formulaSafetyVersion()._unsafeUnwrap()).toBe(2);
    expect(changedFormula.isPersistedAsGeneratedColumn()._unsafeUnwrap()).toBe(true);
  });

  it('keeps a renamed legacy formula in observe ownership', () => {
    const mapper = new DefaultTableMapper();
    const table = mapper
      .toDomain(mapper.toDTO(buildFormulaTable())._unsafeUnwrap())
      ._unsafeUnwrap();
    const restored = table
      .updateFieldName(table.primaryFieldId(), FieldName.create('Renamed formula')._unsafeUnwrap())
      ._unsafeUnwrap();
    const formula = restored.getFields()[0];
    if (!(formula instanceof FormulaField)) throw new Error('Expected formula');
    expect(formula.formulaSafetyVersion()._unsafeUnwrap()).toBeUndefined();
    expect(mapper.toDTO(restored)._unsafeUnwrap().fields[0]).not.toHaveProperty(
      'meta.formulaSafetyVersion'
    );
  });

  it('rehydrates conditional lookup inner field from innerType and innerOptions', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();

    const conditionalLookupId = `fld${'z'.repeat(16)}`;
    const withConditionalLookup = {
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: conditionalLookupId,
          name: 'Conditional Currency Lookup',
          type: 'conditionalLookup' as const,
          options: {
            foreignTableId: `tbl${'b'.repeat(16)}`,
            lookupFieldId: `fld${'c'.repeat(16)}`,
            condition: {
              filter: {
                conjunction: 'and' as const,
                filterSet: [{ fieldId: `fld${'d'.repeat(16)}`, operator: 'is', value: 'open' }],
              },
            },
          },
          innerType: 'number',
          innerOptions: {
            formatting: {
              type: 'currency',
              precision: 1,
              symbol: '¥',
            },
          },
          isLookup: true,
          isConditionalLookup: true,
          isComputed: true,
          isMultipleCellValue: true,
        },
      ],
    };

    const mapped = mapper.toDomain(withConditionalLookup)._unsafeUnwrap();
    const conditionalLookupField = mapped
      .getFields()
      .find((field) => field.id().equals(FieldId.create(conditionalLookupId)._unsafeUnwrap()));

    expect(conditionalLookupField).toBeInstanceOf(ConditionalLookupField);
    expect((conditionalLookupField as ConditionalLookupField).isPending()).toBe(false);

    const innerField = (conditionalLookupField as ConditionalLookupField)
      .innerField()
      ._unsafeUnwrap();
    expect(innerField).toBeInstanceOf(NumberField);
    expect((innerField as NumberField).formatting().toDto()).toEqual({
      type: 'currency',
      precision: 1,
      symbol: '¥',
    });
  });

  it('reads a stored over-long lookup date pattern as ISO, also in the display patch', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const longDate = 'Y'.repeat(101);
    const conditionalLookupId = `fld${'z'.repeat(16)}`;
    const withConditionalLookup = {
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: conditionalLookupId,
          name: 'Conditional Date Lookup',
          type: 'conditionalLookup' as const,
          options: {
            foreignTableId: `tbl${'b'.repeat(16)}`,
            lookupFieldId: `fld${'c'.repeat(16)}`,
            condition: {
              filter: {
                conjunction: 'and' as const,
                filterSet: [{ fieldId: `fld${'d'.repeat(16)}`, operator: 'is', value: 'open' }],
              },
            },
          },
          innerType: 'date',
          innerOptions: { formatting: { date: longDate, time: 'None', timeZone: 'UTC' } },
          isLookup: true,
          isConditionalLookup: true,
          isComputed: true,
          isMultipleCellValue: true,
        },
      ],
    };

    const mapped = mapper.toDomain(withConditionalLookup)._unsafeUnwrap();
    const roundTripped = mapper
      .toDTO(mapped)
      ._unsafeUnwrap()
      .fields.find((field) => field.id === conditionalLookupId);

    expect(roundTripped).toBeDefined();
    expect(JSON.stringify(roundTripped)).not.toContain(longDate);
    expect(JSON.stringify(roundTripped)).toContain('"date":"YYYY-MM-DD"');
  });

  it('falls back to pending conditional lookup when inner field value type cannot be resolved', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();

    const conditionalLookupId = `fld${'y'.repeat(16)}`;
    const withPendingInner = {
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: conditionalLookupId,
          name: 'Conditional Formula Lookup',
          type: 'conditionalLookup' as const,
          options: {
            foreignTableId: `tbl${'b'.repeat(16)}`,
            lookupFieldId: `fld${'c'.repeat(16)}`,
            condition: {
              filter: {
                conjunction: 'and' as const,
                filterSet: [{ fieldId: `fld${'d'.repeat(16)}`, operator: 'is', value: 'open' }],
              },
            },
          },
          innerType: 'formula',
          innerOptions: {
            expression: '1',
          },
          isLookup: true,
          isConditionalLookup: true,
          isComputed: true,
          isMultipleCellValue: true,
        },
      ],
    };

    const mapped = mapper.toDomain(withPendingInner)._unsafeUnwrap();
    const conditionalLookupField = mapped
      .getFields()
      .find((field) => field.id().equals(FieldId.create(conditionalLookupId)._unsafeUnwrap()));

    expect(conditionalLookupField).toBeInstanceOf(ConditionalLookupField);
    expect((conditionalLookupField as ConditionalLookupField).isPending()).toBe(true);
  });

  it('preserves lookup dbFieldName instead of inheriting the inner system column', () => {
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(buildTable())._unsafeUnwrap();

    const lookupFieldId = `fld${'q'.repeat(16)}`;
    const lookupDbFieldName = 'lookup_auto_number_q';

    const withLookup = {
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: lookupFieldId,
          name: 'Lookup Auto Number',
          type: 'autoNumber' as const,
          options: {
            expression: 'AUTO_NUMBER()',
          },
          isLookup: true,
          isComputed: true,
          dbFieldName: lookupDbFieldName,
          dbFieldType: 'INTEGER',
          cellValueType: 'number' as const,
          isMultipleCellValue: false,
          lookupOptions: {
            foreignTableId: `tbl${'b'.repeat(16)}`,
            linkFieldId: `fld${'c'.repeat(16)}`,
            lookupFieldId: `fld${'d'.repeat(16)}`,
            relationship: 'manyOne' as const,
          },
        },
      ],
    };

    const mapped = mapper.toDomain(withLookup)._unsafeUnwrap();
    const mappedLookupField = mapped
      .getFields()
      .find((field) => field.id().equals(FieldId.create(lookupFieldId)._unsafeUnwrap()));
    expect(mappedLookupField).toBeInstanceOf(LookupField);
    expect((mappedLookupField as LookupField).innerFieldType()._unsafeUnwrap().toString()).toBe(
      'autoNumber'
    );

    const roundTripped = mapper.toDTO(mapped)._unsafeUnwrap();
    const lookupField = roundTripped.fields.find((field) => field.id === lookupFieldId);

    expect(lookupField?.dbFieldName).toBe(lookupDbFieldName);
    expect(lookupField?.dbFieldName).not.toBe('__auto_number');
  });

  it('enriches lookup options with link fk metadata and resolves cellValueType', () => {
    const baseId = BaseId.create(`bse${'r'.repeat(16)}`)._unsafeUnwrap();
    const tableId = TableId.create(`tbl${'r'.repeat(16)}`)._unsafeUnwrap();
    const primaryFieldId = createFieldId('s')._unsafeUnwrap();
    const linkFieldId = createFieldId('t')._unsafeUnwrap();
    const lookupFieldId = createFieldId('u')._unsafeUnwrap();
    const foreignTableId = TableId.create(`tbl${'v'.repeat(16)}`)._unsafeUnwrap();
    const foreignTargetFieldId = createFieldId('w')._unsafeUnwrap();

    const linkConfig = LinkFieldConfig.create({
      relationship: LinkRelationship.manyOne().toString(),
      foreignTableId: foreignTableId.toString(),
      lookupFieldId: foreignTargetFieldId.toString(),
      // mutable link config that must NOT be copied into the lookup's options
      visibleFieldIds: [foreignTargetFieldId.toString()],
    })._unsafeUnwrap();

    const builder = Table.builder()
      .withId(tableId)
      .withBaseId(baseId)
      .withName(TableName.create('Lookup Enrichment')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(primaryFieldId)
      .withName(FieldName.create('Title')._unsafeUnwrap())
      .primary()
      .done();
    builder
      .field()
      .link()
      .withId(linkFieldId)
      .withName(FieldName.create('Link')._unsafeUnwrap())
      .withConfig(linkConfig)
      .done();
    builder
      .field()
      .lookup()
      .withId(lookupFieldId)
      .withName(FieldName.create('Lookup Amount')._unsafeUnwrap())
      .withInnerField(
        NumberField.create({
          id: createFieldId('x')._unsafeUnwrap(),
          name: FieldName.create('Amount')._unsafeUnwrap(),
          formatting: NumberFormatting.create({ type: 'decimal', precision: 2 })._unsafeUnwrap(),
        })._unsafeUnwrap()
      )
      .withLookupOptions(
        LookupOptions.create({
          linkFieldId: linkFieldId.toString(),
          foreignTableId: foreignTableId.toString(),
          lookupFieldId: foreignTargetFieldId.toString(),
        })._unsafeUnwrap()
      )
      .withIsMultipleCellValue(false)
      .done();
    builder.view().defaultGrid().done();

    const table = builder.build()._unsafeUnwrap();
    const dto = new DefaultTableMapper().toDTO(table)._unsafeUnwrap();

    const lookupDto = dto.fields.find((field) => field.id === lookupFieldId.toString()) as
      | (ITableFieldPersistenceDTO & {
          lookupOptions?: Record<string, unknown>;
          cellValueType?: string;
        })
      | undefined;

    // The lookup must carry the parent link's stable physical join metadata so it passes
    // fieldVoSchema on the client.
    expect(lookupDto?.lookupOptions?.fkHostTableName).toBeTruthy();
    expect(lookupDto?.lookupOptions?.selfKeyName).toBeTruthy();
    expect(lookupDto?.lookupOptions?.foreignKeyName).toBeTruthy();
    expect(lookupDto?.lookupOptions?.linkFieldId).toBe(linkFieldId.toString());
    // cellValueType must be resolved (not null) so the shape-refresh op does not corrupt the field.
    expect(lookupDto?.cellValueType).toBe('number');
    expect(lookupDto?.type).toBe('number');

    // The lookup must NOT bake in the link's mutable record-scoping config (would go stale).
    const linkDto = dto.fields.find((field) => field.id === linkFieldId.toString()) as
      | (ITableFieldPersistenceDTO & { options?: Record<string, unknown> })
      | undefined;
    expect((linkDto?.options as Record<string, unknown>)?.visibleFieldIds).toBeTruthy();
    const allowedLookupKeys = new Set([
      'linkFieldId',
      'lookupFieldId',
      'foreignTableId',
      'relationship',
      'fkHostTableName',
      'selfKeyName',
      'foreignKeyName',
      'filter',
      'sort',
      'limit',
    ]);
    for (const key of Object.keys(lookupDto?.lookupOptions ?? {})) {
      expect(allowedLookupKeys.has(key)).toBe(true);
    }
    expect(lookupDto?.lookupOptions).not.toHaveProperty('visibleFieldIds');
    expect(lookupDto?.lookupOptions).not.toHaveProperty('filterByViewId');
  });

  it('rehydrates conditional lookup inner formula when result type is provided', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();

    const conditionalLookupId = `fld${'w'.repeat(16)}`;
    const withFormulaInner = {
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: conditionalLookupId,
          name: 'Conditional Formula Lookup',
          type: 'conditionalLookup' as const,
          options: {
            foreignTableId: `tbl${'b'.repeat(16)}`,
            lookupFieldId: `fld${'c'.repeat(16)}`,
            condition: {
              filter: {
                conjunction: 'and' as const,
                filterSet: [{ fieldId: `fld${'d'.repeat(16)}`, operator: 'is', value: 'open' }],
              },
            },
          },
          innerType: 'formula',
          innerOptions: {
            expression: 'NOW()',
            formatting: {
              date: 'YYYY-MM-DD',
              time: 'HH:mm',
              timeZone: 'utc',
            },
          },
          cellValueType: 'dateTime',
          isLookup: true,
          isConditionalLookup: true,
          isComputed: true,
          isMultipleCellValue: false,
        },
      ],
    };

    const mapped = mapper.toDomain(withFormulaInner)._unsafeUnwrap();
    const conditionalLookupField = mapped
      .getFields()
      .find((field) => field.id().equals(FieldId.create(conditionalLookupId)._unsafeUnwrap()));

    expect(conditionalLookupField).toBeInstanceOf(ConditionalLookupField);
    expect((conditionalLookupField as ConditionalLookupField).isPending()).toBe(false);

    const innerField = (conditionalLookupField as ConditionalLookupField)
      .innerField()
      ._unsafeUnwrap();
    expect(innerField).toBeInstanceOf(FormulaField);
    expect((innerField as FormulaField).formatting()?.toDto()).toEqual({
      date: 'YYYY-MM-DD',
      time: 'HH:mm',
      timeZone: 'utc',
    });
  });

  it('merges conditional lookup inner options patch when persisting', () => {
    const baseId = BaseId.create(`bse${'m'.repeat(16)}`)._unsafeUnwrap();
    const tableId = TableId.create(`tbl${'m'.repeat(16)}`)._unsafeUnwrap();
    const primaryFieldId = FieldId.create(`fld${'m'.repeat(16)}`)._unsafeUnwrap();
    const innerFieldId = FieldId.create(`fld${'n'.repeat(16)}`)._unsafeUnwrap();
    const conditionalLookupId = FieldId.create(`fld${'o'.repeat(16)}`)._unsafeUnwrap();

    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('Conditional Lookup Patch')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(primaryFieldId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder.addFieldFromResult(
      ConditionalLookupField.create({
        id: conditionalLookupId,
        name: FieldName.create('Amount Lookup')._unsafeUnwrap(),
        innerField: NumberField.create({
          id: innerFieldId,
          name: FieldName.create('Amount')._unsafeUnwrap(),
          formatting: NumberFormatting.create({ type: 'decimal', precision: 2 })._unsafeUnwrap(),
        })._unsafeUnwrap(),
        conditionalLookupOptions: ConditionalLookupOptions.create({
          foreignTableId: `tbl${'p'.repeat(16)}`,
          lookupFieldId: `fld${'q'.repeat(16)}`,
          condition: {
            filter: {
              conjunction: 'and',
              filterSet: [{ fieldId: primaryFieldId.toString(), operator: 'is', value: 'open' }],
            },
          },
        })._unsafeUnwrap(),
        innerOptionsPatch: {
          formatting: {
            type: 'currency',
            precision: 1,
            symbol: '¥',
          },
        },
      })
    );
    builder.view().defaultGrid().done();
    const table = builder.build()._unsafeUnwrap();

    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const persisted = dto.fields.find((field) => field.id === conditionalLookupId.toString()) as
      | (typeof dto.fields)[number]
      | undefined;

    expect(persisted?.type).toBe('conditionalLookup');
    if (!persisted || persisted.type !== 'conditionalLookup') {
      return;
    }
    expect(persisted.innerOptions).toEqual({
      formatting: {
        type: 'currency',
        precision: 1,
        symbol: '¥',
      },
    });
  });

  it('strips formula expression when persisting lookup-of-formula options', () => {
    const baseId = BaseId.create(`bse${'l'.repeat(16)}`)._unsafeUnwrap();
    const tableId = TableId.create(`tbl${'l'.repeat(16)}`)._unsafeUnwrap();
    const primaryFieldId = FieldId.create(`fld${'l'.repeat(16)}`)._unsafeUnwrap();
    const lookupFieldId = FieldId.create(`fld${'m'.repeat(16)}`)._unsafeUnwrap();
    const innerFieldId = FieldId.create(`fld${'n'.repeat(16)}`)._unsafeUnwrap();

    const builder = Table.builder()
      .withBaseId(baseId)
      .withId(tableId)
      .withName(TableName.create('Formula Lookup Persist')._unsafeUnwrap());
    builder
      .field()
      .singleLineText()
      .withId(primaryFieldId)
      .withName(FieldName.create('Name')._unsafeUnwrap())
      .primary()
      .done();
    builder.addFieldFromResult(
      LookupField.create({
        id: lookupFieldId,
        name: FieldName.create('Batch Name Lookup')._unsafeUnwrap(),
        innerField: FormulaField.create({
          id: innerFieldId,
          name: FieldName.create('Batch Display')._unsafeUnwrap(),
          expression: FormulaExpression.create(
            `CONCATENATE({${`fld${'a'.repeat(16)}`}}, ' / ', {${`fld${'b'.repeat(16)}`}})`
          )._unsafeUnwrap(),
          timeZone: TimeZone.create('Asia/Shanghai')._unsafeUnwrap(),
          showAs: SingleLineTextShowAs.create({ type: 'url' })._unsafeUnwrap(),
          resultType: {
            cellValueType: CellValueType.string(),
            isMultipleCellValue: CellValueMultiplicity.single(),
          },
        })._unsafeUnwrap(),
        lookupOptions: LookupOptions.create({
          linkFieldId: `fld${'o'.repeat(16)}`,
          foreignTableId: `tbl${'o'.repeat(16)}`,
          lookupFieldId: `fld${'p'.repeat(16)}`,
        })._unsafeUnwrap(),
      })
    );
    builder.view().defaultGrid().done();

    const table = builder.build()._unsafeUnwrap();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const persisted = dto.fields.find((field) => field.id === lookupFieldId.toString());

    expect(persisted).toMatchObject({
      id: lookupFieldId.toString(),
      type: 'formula',
      isLookup: true,
      options: {
        expression: '""',
        showAs: {
          type: 'url',
        },
      },
    });
    expect((persisted?.options as { timeZone?: string } | undefined)?.timeZone).toBeUndefined();
  });

  it.each([
    {
      label: 'scalar ring',
      multiple: false,
      showAs: { type: 'ring', color: 'blue', showValue: true, maxValue: 100 },
      retained: true,
    },
    {
      label: 'scalar bar',
      multiple: false,
      showAs: { type: 'bar', color: 'blue', showValue: true, maxValue: 100 },
      retained: true,
    },
    {
      label: 'multiple ring',
      multiple: true,
      showAs: { type: 'ring', color: 'blue', showValue: true, maxValue: 100 },
      retained: false,
    },
    {
      label: 'multiple scalar bar',
      multiple: true,
      showAs: { type: 'bar', color: 'blue', showValue: true, maxValue: 100 },
      retained: false,
    },
    {
      label: 'multiple bar',
      multiple: true,
      showAs: { type: 'bar', color: 'blue' },
      retained: true,
    },
    {
      label: 'multiple line',
      multiple: true,
      showAs: { type: 'line', color: 'blue' },
      retained: true,
    },
  ] as const)('normalizes lookup display for $label (T7745)', ({ multiple, showAs, retained }) => {
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(buildTable())._unsafeUnwrap();
    const lookupId = `fld${'q'.repeat(16)}`;
    const formatting = { type: 'currency' as const, precision: 1, symbol: '¥' };
    // Legacy lookup rows contain storage type metadata outside the authoring DTO union.
    const table = mapper
      .toDomain({
        ...dto,
        fields: [
          ...dto.fields,
          {
            id: lookupId,
            name: 'Display Lookup',
            type: 'number',
            isLookup: true,
            isComputed: true,
            isMultipleCellValue: multiple,
            cellValueType: 'number',
            options: { formatting, showAs },
            lookupOptions: {
              foreignTableId: `tbl${'r'.repeat(16)}`,
              linkFieldId: `fld${'s'.repeat(16)}`,
              lookupFieldId: `fld${'t'.repeat(16)}`,
            },
          },
        ],
      } as unknown as ITablePersistenceDTO)
      ._unsafeUnwrap();
    const persisted = mapper
      .toDTO(table)
      ._unsafeUnwrap()
      .fields.find((field) => field.id === lookupId);
    expect(persisted?.options).toEqual(retained ? { formatting, showAs } : { formatting });
  });

  it('restores lookup display options patch after reload', () => {
    const mapper = new DefaultTableMapper();
    const dto = {
      id: `tbl${'r'.repeat(16)}`,
      baseId: `bse${'r'.repeat(16)}`,
      name: 'Lookup Reload',
      primaryFieldId: `fld${'r'.repeat(16)}`,
      fields: [
        {
          id: `fld${'r'.repeat(16)}`,
          name: 'Name',
          type: 'singleLineText' as const,
        },
        {
          id: `fld${'s'.repeat(16)}`,
          name: 'Amount Lookup',
          type: 'formula' as const,
          isLookup: true,
          isComputed: true,
          options: {
            expression: '""',
            formatting: { type: 'currency', precision: 1, symbol: '¥' },
          },
          lookupOptions: {
            linkFieldId: `fld${'t'.repeat(16)}`,
            foreignTableId: `tbl${'t'.repeat(16)}`,
            lookupFieldId: `fld${'u'.repeat(16)}`,
          },
          cellValueType: 'number',
          isMultipleCellValue: false,
        },
      ],
      views: [],
    };

    const table = mapper.toDomain(dto as never)._unsafeUnwrap();
    const lookup = table
      .getFields()
      .find((field) => field.id().toString() === `fld${'s'.repeat(16)}`);
    expect(lookup).toBeInstanceOf(LookupField);
    expect((lookup as LookupField).innerOptionsPatch()).toEqual({
      formatting: { type: 'currency', precision: 1, symbol: '¥' },
    });
  });

  it('restores showAs null tombstone after lookup reload', () => {
    const mapper = new DefaultTableMapper();
    const dto = {
      id: `tbl${'r'.repeat(16)}`,
      baseId: `bse${'r'.repeat(16)}`,
      name: 'Lookup Reload Tombstone',
      primaryFieldId: `fld${'r'.repeat(16)}`,
      fields: [
        {
          id: `fld${'r'.repeat(16)}`,
          name: 'Name',
          type: 'singleLineText' as const,
        },
        {
          id: `fld${'s'.repeat(16)}`,
          name: 'Amount Lookup',
          type: 'formula' as const,
          isLookup: true,
          isComputed: true,
          options: {
            expression: '""',
            formatting: { type: 'currency', precision: 1, symbol: '¥' },
            showAs: null,
          },
          lookupOptions: {
            linkFieldId: `fld${'t'.repeat(16)}`,
            foreignTableId: `tbl${'t'.repeat(16)}`,
            lookupFieldId: `fld${'u'.repeat(16)}`,
          },
          cellValueType: 'number',
          isMultipleCellValue: false,
        },
      ],
      views: [],
    };

    const table = mapper.toDomain(dto as never)._unsafeUnwrap();
    const lookup = table
      .getFields()
      .find((field) => field.id().toString() === `fld${'s'.repeat(16)}`);
    expect(lookup).toBeInstanceOf(LookupField);
    expect((lookup as LookupField).innerOptionsPatch()).toEqual({
      formatting: { type: 'currency', precision: 1, symbol: '¥' },
      showAs: null,
    });

    const persisted = mapper
      .toDTO(table)
      ._unsafeUnwrap()
      .fields.find((field) => field.id === `fld${'s'.repeat(16)}`);
    expect(persisted?.options).toMatchObject({
      expression: '""',
      formatting: { type: 'currency', precision: 1, symbol: '¥' },
      showAs: null,
    });
  });

  it('falls back to pending lookup when legacy link-lookup inner options are invalid', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();

    const lookupId = `fld${'x'.repeat(16)}`;
    const withBrokenLinkLookup = {
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: lookupId,
          name: 'Legacy Link Lookup',
          type: 'link' as const,
          options: {},
          lookupOptions: {
            linkFieldId: `fld${'a'.repeat(16)}`,
            foreignTableId: `tbl${'b'.repeat(16)}`,
            lookupFieldId: `fld${'c'.repeat(16)}`,
          },
          isLookup: true,
          isComputed: true,
        },
      ],
    } as unknown as Parameters<DefaultTableMapper['toDomain']>[0];

    const mapped = mapper.toDomain(withBrokenLinkLookup)._unsafeUnwrap();
    const lookupField = mapped
      .getFields()
      .find((field) => field.id().equals(FieldId.create(lookupId)._unsafeUnwrap()));

    expect(lookupField).toBeInstanceOf(LookupField);
    expect((lookupField as LookupField).isPending()).toBe(true);
  });

  it('rehydrates lookup-of-rollup from v1 persistence without aborting the table', () => {
    const mapper = new DefaultTableMapper();
    const tableId = `tbl${'p'.repeat(16)}`;
    const baseId = `bse${'p'.repeat(16)}`;
    const nameFieldId = `fld${'p'.repeat(16)}`;
    const linkFieldId = `fld${'q'.repeat(16)}`;
    const lookupRollupFieldId = `fld${'r'.repeat(16)}`;
    const foreignTableId = `tbl${'f'.repeat(16)}`;
    const foreignRollupFieldId = `fld${'s'.repeat(16)}`;

    const mapped = mapper
      .toDomain({
        id: tableId,
        baseId,
        name: 'Payroll',
        primaryFieldId: nameFieldId,
        fields: [
          {
            id: nameFieldId,
            name: 'Title',
            type: 'singleLineText',
          },
          {
            id: linkFieldId,
            name: 'Employee',
            type: 'link',
            options: {
              relationship: 'manyOne',
              foreignTableId,
              lookupFieldId: `fld${'t'.repeat(16)}`,
              isOneWay: true,
              fkHostTableName: `${baseId}.Payroll`,
              selfKeyName: '__id',
              foreignKeyName: `__fk_${linkFieldId}`,
            },
          },
          {
            id: lookupRollupFieldId,
            name: 'Overtime Rate',
            type: 'rollup',
            isLookup: true,
            isComputed: true,
            options: {
              expression: 'max({values})',
              timeZone: 'Asia/Shanghai',
              formatting: { type: 'decimal', precision: 0 },
            },
            lookupOptions: {
              linkFieldId,
              foreignTableId,
              lookupFieldId: foreignRollupFieldId,
              relationship: 'manyOne',
              fkHostTableName: `${baseId}.Payroll`,
              selfKeyName: '__id',
              foreignKeyName: `__fk_${linkFieldId}`,
            },
            config: {
              linkFieldId,
              foreignTableId,
              lookupFieldId: foreignRollupFieldId,
            },
            cellValueType: 'number',
            isMultipleCellValue: false,
          },
        ],
        views: [],
      } as never)
      ._unsafeUnwrap();

    const lookup = mapped
      .getFields()
      .find((field) => field.id().toString() === lookupRollupFieldId);
    expect(lookup).toBeInstanceOf(LookupField);
    expect((lookup as LookupField).isPending()).toBe(false);
  });

  it('rehydrates lookup-of-rollup when only lookupOptions are present', () => {
    const mapper = new DefaultTableMapper();
    const tableId = `tbl${'u'.repeat(16)}`;
    const baseId = `bse${'u'.repeat(16)}`;
    const nameFieldId = `fld${'u'.repeat(16)}`;
    const linkFieldId = `fld${'v'.repeat(16)}`;
    const lookupRollupFieldId = `fld${'w'.repeat(16)}`;

    const result = mapper.toDomain({
      id: tableId,
      baseId,
      name: 'Payroll Vo',
      primaryFieldId: nameFieldId,
      fields: [
        {
          id: nameFieldId,
          name: 'Title',
          type: 'singleLineText',
        },
        {
          id: linkFieldId,
          name: 'Employee',
          type: 'link',
          options: {
            relationship: 'manyOne',
            foreignTableId: `tbl${'g'.repeat(16)}`,
            lookupFieldId: `fld${'x'.repeat(16)}`,
            isOneWay: true,
            fkHostTableName: `${baseId}.Payroll`,
            selfKeyName: '__id',
            foreignKeyName: `__fk_${linkFieldId}`,
          },
        },
        {
          id: lookupRollupFieldId,
          name: 'Overtime Rate',
          type: 'rollup',
          isLookup: true,
          isComputed: true,
          options: {
            expression: 'max({values})',
            timeZone: 'Asia/Shanghai',
            formatting: { type: 'decimal', precision: 0 },
          },
          lookupOptions: {
            linkFieldId,
            foreignTableId: `tbl${'g'.repeat(16)}`,
            lookupFieldId: `fld${'y'.repeat(16)}`,
          },
          cellValueType: 'number',
          isMultipleCellValue: false,
        },
      ],
      views: [],
    } as never);

    expect(result.isOk()).toBe(true);
    const lookup = result
      ._unsafeUnwrap()
      .getFields()
      .find((field) => field.id().toString() === lookupRollupFieldId);
    expect(lookup).toBeInstanceOf(LookupField);
    expect((lookup as LookupField).isPending()).toBe(false);
  });

  it('loads a lookup-of-rollup when expression and config are both missing', () => {
    const mapper = new DefaultTableMapper();
    const tableId = `tbl${'h'.repeat(16)}`;
    const baseId = `bse${'h'.repeat(16)}`;
    const nameFieldId = `fld${'h'.repeat(16)}`;
    const lookupRollupFieldId = `fld${'i'.repeat(16)}`;

    const result = mapper.toDomain({
      id: tableId,
      baseId,
      name: 'Payroll Invalid Expression',
      primaryFieldId: nameFieldId,
      fields: [
        {
          id: nameFieldId,
          name: 'Title',
          type: 'singleLineText',
        },
        {
          id: lookupRollupFieldId,
          name: 'Overtime Rate',
          type: 'rollup',
          isLookup: true,
          isComputed: true,
          options: {
            timeZone: 'Asia/Shanghai',
          },
          lookupOptions: {
            linkFieldId: `fld${'j'.repeat(16)}`,
            foreignTableId: `tbl${'k'.repeat(16)}`,
            lookupFieldId: `fld${'l'.repeat(16)}`,
          },
          cellValueType: 'number',
          isMultipleCellValue: false,
        },
      ],
      views: [],
    } as never);

    expect(result.isOk()).toBe(true);
    const lookup = result
      ._unsafeUnwrap()
      .getFields()
      .find((field) => field.id().toString() === lookupRollupFieldId);
    expect(lookup).toBeInstanceOf(LookupField);
    expect((lookup as LookupField).isPending()).toBe(false);
  });

  it('maps link fields without db config when persisting duplicate-style tables', () => {
    const dto = {
      id: `tbl${'q'.repeat(16)}`,
      baseId: `bse${'q'.repeat(16)}`,
      name: 'Legacy Link Lookup Source',
      dbTableName: `bse${'q'.repeat(16)}.tbl${'q'.repeat(16)}`,
      primaryFieldId: `fld${'q'.repeat(16)}`,
      fields: [
        {
          id: `fld${'q'.repeat(16)}`,
          name: 'Name',
          type: 'singleLineText' as const,
        },
        {
          id: `fld${'r'.repeat(16)}`,
          name: 'Vendor',
          type: 'link' as const,
          options: {
            relationship: 'manyMany' as const,
            foreignTableId: `tbl${'s'.repeat(16)}`,
            lookupFieldId: `fld${'q'.repeat(16)}`,
          },
        },
        {
          id: `fld${'t'.repeat(16)}`,
          name: 'Vendor Link Lookup',
          type: 'link' as const,
          isLookup: true,
          isComputed: true,
          isMultipleCellValue: true,
          options: {
            relationship: 'manyMany' as const,
            foreignTableId: `tbl${'u'.repeat(16)}`,
            lookupFieldId: `fld${'v'.repeat(16)}`,
          },
          lookupOptions: {
            linkFieldId: `fld${'r'.repeat(16)}`,
            foreignTableId: `tbl${'s'.repeat(16)}`,
            lookupFieldId: `fld${'w'.repeat(16)}`,
            relationship: 'manyMany' as const,
          },
        },
      ],
      views: [
        {
          id: `viw${'q'.repeat(16)}`,
          type: 'grid' as const,
          name: 'Grid',
          columnMeta: {
            [`fld${'q'.repeat(16)}`]: { order: 0 },
            [`fld${'r'.repeat(16)}`]: { order: 1 },
            [`fld${'t'.repeat(16)}`]: { order: 2 },
          },
        },
      ],
    } as Parameters<DefaultTableMapper['toDomain']>[0];

    const mapper = new DefaultTableMapper();
    const table = mapper.toDomain(dto)._unsafeUnwrap();
    const persisted = mapper.toDTO(table)._unsafeUnwrap();

    const linkField = persisted.fields.find((field) => field.id === `fld${'r'.repeat(16)}`);
    const lookupField = persisted.fields.find((field) => field.id === `fld${'t'.repeat(16)}`);

    expect(linkField).toMatchObject({
      id: `fld${'r'.repeat(16)}`,
      type: 'link',
      options: {
        relationship: 'manyMany',
        foreignTableId: `tbl${'s'.repeat(16)}`,
        lookupFieldId: `fld${'q'.repeat(16)}`,
      },
    });
    expect(lookupField).toMatchObject({
      id: `fld${'t'.repeat(16)}`,
      type: 'link',
      isLookup: true,
      lookupOptions: {
        linkFieldId: `fld${'r'.repeat(16)}`,
        foreignTableId: `tbl${'s'.repeat(16)}`,
        lookupFieldId: `fld${'w'.repeat(16)}`,
      },
      options: {
        relationship: 'manyMany',
        foreignTableId: `tbl${'u'.repeat(16)}`,
        lookupFieldId: `fld${'v'.repeat(16)}`,
      },
    });
  });

  it('returns validation error for invalid formula formatting in persistence dto', () => {
    const table = buildFormulaTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();

    // Deliberately malformed persisted input exercises runtime validation, not DTO authoring.
    const result = mapper.toDomain({
      ...dto,
      fields: dto.fields.map((field) =>
        field.type === 'formula'
          ? {
              ...field,
              options: {
                ...field.options,
                formatting: { type: 'not-a-valid-format' },
              },
            }
          : field
      ),
    } as unknown as ITablePersistenceDTO);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('Invalid FormulaFormatting');
  });

  it('drops an invalid formula showAs instead of failing the whole read', () => {
    const table = buildFormulaTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();

    const result = mapper.toDomain({
      ...dto,
      fields: dto.fields.map((field) =>
        field.type === 'formula'
          ? {
              ...field,
              options: {
                ...field.options,
                showAs: { type: 'not-a-valid-show-as' },
              },
            }
          : field
      ),
    });

    expect(result.isOk()).toBe(true);
    const formula = result
      ._unsafeUnwrap()
      .getFields()
      .find((field) => field.id().toString() === `fld${'f'.repeat(16)}`);
    expect(formula).toBeInstanceOf(FormulaField);
    expect((formula as FormulaField).showAs()).toBeUndefined();
  });

  // Regression: base bsevORYr71FArRaHqQa kept a number showAs on a field converted
  // to singleLineText ("الأقسام"), which made every read of the base return 500.
  it('keeps a singleLineText field readable when its stored showAs belongs to a number field', () => {
    const mapper = new DefaultTableMapper();
    const fieldId = `fld${'m'.repeat(16)}`;

    const result = mapper.toDomain({
      id: `tbl${'m'.repeat(16)}`,
      baseId: `bse${'m'.repeat(16)}`,
      name: 'Categories',
      primaryFieldId: fieldId,
      fields: [
        {
          id: fieldId,
          name: 'Categories',
          type: 'singleLineText',
          options: {
            formatting: { type: 'decimal', precision: 1 },
            showAs: { type: 'ring', color: 'tealBright', showValue: true, maxValue: 100 },
          },
        },
      ],
      views: [],
    } as never);

    expect(result.isOk()).toBe(true);
    const field = result
      ._unsafeUnwrap()
      .getFields()
      .find((candidate) => candidate.id().toString() === fieldId);
    expect(field).toBeInstanceOf(SingleLineTextField);
    expect((field as SingleLineTextField).showAs()).toBeUndefined();
  });

  it('keeps a number field readable when its stored showAs belongs to a text field', () => {
    const mapper = new DefaultTableMapper();
    const fieldId = `fld${'n'.repeat(16)}`;

    const result = mapper.toDomain({
      id: `tbl${'n'.repeat(16)}`,
      baseId: `bse${'n'.repeat(16)}`,
      name: 'Amounts',
      primaryFieldId: fieldId,
      fields: [
        {
          id: fieldId,
          name: 'Amount',
          type: 'number',
          options: { showAs: { type: 'email' } },
        },
      ],
      views: [],
    } as never);

    expect(result.isOk()).toBe(true);
    const field = result
      ._unsafeUnwrap()
      .getFields()
      .find((candidate) => candidate.id().toString() === fieldId);
    expect(field).toBeInstanceOf(NumberField);
    expect((field as NumberField).showAs()).toBeUndefined();
  });

  it('returns validation error for invalid trackedFieldIds on generated fields', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();

    const withInvalidTrackedFieldIds = {
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: `fld${'y'.repeat(16)}`,
          name: 'Last Modified By',
          type: 'lastModifiedBy' as const,
          options: {
            trackedFieldIds: 'invalid',
          },
          meta: {},
        },
      ],
    };

    // Deliberately malformed persisted input exercises runtime validation, not DTO authoring.
    const result = mapper.toDomain(withInvalidTrackedFieldIds as unknown as ITablePersistenceDTO);

    expect(result.isErr()).toBe(true);
    expect(result._unsafeUnwrapErr().message).toContain('Invalid trackedFieldIds');
  });

  it('rehydrates conditional rollup when result type is provided', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const conditionalRollupId = `fld${'r'.repeat(16)}`;

    const withConditionalRollup: ITablePersistenceDTO = {
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: conditionalRollupId,
          name: 'Conditional Rollup',
          type: 'conditionalRollup' as const,
          options: {
            expression: 'countall({values})',
            formatting: {
              type: 'currency',
              precision: 2,
              symbol: '$',
            },
          },
          config: {
            foreignTableId: `tbl${'s'.repeat(16)}`,
            lookupFieldId: `fld${'t'.repeat(16)}`,
            condition: {
              filter: {
                conjunction: 'and' as const,
                filterSet: [{ fieldId: `fld${'u'.repeat(16)}`, operator: 'is', value: 'open' }],
              },
            },
          },
          cellValueType: 'number',
          isMultipleCellValue: false,
          isComputed: true,
        },
      ],
    };

    const mapped = mapper.toDomain(withConditionalRollup)._unsafeUnwrap();
    const conditionalRollupField = mapped
      .getFields()
      .find((field) => field.id().equals(FieldId.create(conditionalRollupId)._unsafeUnwrap()));

    expect(conditionalRollupField).toBeInstanceOf(ConditionalRollupField);
    expect((conditionalRollupField as ConditionalRollupField).hasError().isError()).toBe(false);
    expect(
      (conditionalRollupField as ConditionalRollupField).cellValueType()._unsafeUnwrap().toString()
    ).toBe('number');
  });

  it('loads a lookup-of-rollup whose persisted options lost the rollup expression', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const lookupOfRollupId = `fld${'z'.repeat(16)}`;

    // Legacy persisted rows can lack the expression required by newly authored rollup DTOs.
    const result = mapper.toDomain({
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: lookupOfRollupId,
          name: 'Overtime Rate',
          type: 'rollup' as const,
          isLookup: true,
          isComputed: true,
          options: {
            formatting: { type: 'decimal', precision: 0 },
          },
          lookupOptions: {
            linkFieldId: `fld${'c'.repeat(16)}`,
            lookupFieldId: `fld${'d'.repeat(16)}`,
            foreignTableId: `tbl${'b'.repeat(16)}`,
            relationship: 'manyOne' as const,
          },
          config: {
            linkFieldId: `fld${'c'.repeat(16)}`,
            lookupFieldId: `fld${'d'.repeat(16)}`,
            foreignTableId: `tbl${'b'.repeat(16)}`,
            relationship: 'manyOne' as const,
          },
          cellValueType: 'number',
          isMultipleCellValue: false,
        },
      ],
    } as unknown as ITablePersistenceDTO);

    expect(result.isOk(), result.isErr() ? result.error.message : undefined).toBe(true);
    const mapped = result._unsafeUnwrap();
    const field = mapped
      .getFields()
      .find((candidate) => candidate.id().equals(FieldId.create(lookupOfRollupId)._unsafeUnwrap()));
    expect(field).toBeInstanceOf(LookupField);
  });

  it('rehydrates a rollup whose persisted options lost the expression instead of failing the table', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const rollupId = `fld${'x'.repeat(16)}`;

    // Legacy persisted rows can lack the expression required by newly authored rollup DTOs.
    const result = mapper.toDomain({
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: rollupId,
          name: 'Total Amount',
          type: 'rollup' as const,
          isComputed: true,
          options: {
            formatting: { type: 'decimal', precision: 2 },
          },
          config: {
            linkFieldId: `fld${'c'.repeat(16)}`,
            lookupFieldId: `fld${'d'.repeat(16)}`,
            foreignTableId: `tbl${'b'.repeat(16)}`,
            relationship: 'oneMany' as const,
          },
          cellValueType: 'number',
          isMultipleCellValue: false,
        },
      ],
    } as unknown as ITablePersistenceDTO);

    expect(result.isOk(), result.isErr() ? result.error.message : undefined).toBe(true);
    const mapped = result._unsafeUnwrap();
    const field = mapped
      .getFields()
      .find((candidate) => candidate.id().equals(FieldId.create(rollupId)._unsafeUnwrap()));
    expect(field).toBeDefined();
    expect(field?.hasError().isError()).toBe(true);
  });

  it('loads a conditionalLookup targeting a formula as pending when persisted innerOptions is undefined', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const conditionalLookupId = `fld${'y'.repeat(16)}`;

    const result = mapper.toDomain({
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: conditionalLookupId,
          name: 'Conditional Formula Lookup',
          type: 'conditionalLookup' as const,
          isLookup: true,
          isConditionalLookup: true,
          isComputed: true,
          options: {
            foreignTableId: `tbl${'b'.repeat(16)}`,
            lookupFieldId: `fld${'c'.repeat(16)}`,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: `fld${'d'.repeat(16)}`, operator: 'is', value: 'open' }],
              },
            },
          },
          innerType: 'formula',
          innerOptions: undefined,
          cellValueType: 'string',
          isMultipleCellValue: true,
        },
      ],
    } as unknown as ITablePersistenceDTO);

    expect(result.isOk(), result.isErr() ? result.error.message : undefined).toBe(true);
    const mapped = result._unsafeUnwrap();
    const field = mapped
      .getFields()
      .find((candidate) =>
        candidate.id().equals(FieldId.create(conditionalLookupId)._unsafeUnwrap())
      );
    expect(field).toBeInstanceOf(ConditionalLookupField);
    expect((field as ConditionalLookupField).isPending()).toBe(true);
  });

  it('preserves valid formula expression and timeZone on conditionalLookup innerOptions', () => {
    const table = buildTable();
    const mapper = new DefaultTableMapper();
    const dto = mapper.toDTO(table)._unsafeUnwrap();
    const conditionalLookupId = `fld${'q'.repeat(16)}`;

    const result = mapper.toDomain({
      ...dto,
      fields: [
        ...dto.fields,
        {
          id: conditionalLookupId,
          name: 'Conditional Formula Lookup With Options',
          type: 'conditionalLookup' as const,
          isLookup: true,
          isConditionalLookup: true,
          isComputed: true,
          options: {
            foreignTableId: `tbl${'b'.repeat(16)}`,
            lookupFieldId: `fld${'c'.repeat(16)}`,
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: `fld${'d'.repeat(16)}`, operator: 'is', value: 'open' }],
              },
            },
          },
          innerType: 'formula',
          innerOptions: {
            expression: `{fld${'c'.repeat(16)}}`,
            timeZone: 'Asia/Shanghai',
          },
          cellValueType: 'string',
          isMultipleCellValue: true,
        },
      ],
    } as unknown as ITablePersistenceDTO);

    expect(result.isOk(), result.isErr() ? result.error.message : undefined).toBe(true);
    const mapped = result._unsafeUnwrap();
    const field = mapped
      .getFields()
      .find((candidate) =>
        candidate.id().equals(FieldId.create(conditionalLookupId)._unsafeUnwrap())
      );
    expect(field).toBeInstanceOf(ConditionalLookupField);
    expect((field as ConditionalLookupField).isPending()).toBe(false);
    const inner = (field as ConditionalLookupField).innerField()._unsafeUnwrap();
    expect(inner).toBeInstanceOf(FormulaField);
    expect((inner as FormulaField).expression().toString()).toBe(`{fld${'c'.repeat(16)}}`);
    expect((inner as FormulaField).timeZone()?.toString()).toBe('Asia/Shanghai');
  });
});
