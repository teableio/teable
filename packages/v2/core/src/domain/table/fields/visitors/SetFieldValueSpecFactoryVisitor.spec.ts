import { describe, expect, it } from 'vitest';

import { SetButtonValueSpec } from '../../records/specs/values/SetButtonValueSpec';
import type { SetAttachmentValueSpec } from '../../records/specs/values/SetAttachmentValueSpec';
import type { SetCheckboxValueSpec } from '../../records/specs/values/SetCheckboxValueSpec';
import type { SetLinkValueSpec } from '../../records/specs/values/SetLinkValueSpec';
import type { SetLongTextValueSpec } from '../../records/specs/values/SetLongTextValueSpec';
import type { SetMultipleSelectValueSpec } from '../../records/specs/values/SetMultipleSelectValueSpec';
import type { SetSingleLineTextValueSpec } from '../../records/specs/values/SetSingleLineTextValueSpec';
import type { SetSingleSelectValueSpec } from '../../records/specs/values/SetSingleSelectValueSpec';
import type { SetUserValueSpec } from '../../records/specs/values/SetUserValueSpec';
import { FieldId } from '../FieldId';
import { FieldName } from '../FieldName';
import { AttachmentField } from '../types/AttachmentField';
import { ButtonField } from '../types/ButtonField';
import { CheckboxField } from '../types/CheckboxField';
import { LinkField } from '../types/LinkField';
import { LinkFieldConfig } from '../types/LinkFieldConfig';
import { LongTextField } from '../types/LongTextField';
import { MultipleSelectField } from '../types/MultipleSelectField';
import { SelectOption } from '../types/SelectOption';
import { SingleLineTextField } from '../types/SingleLineTextField';
import { SingleSelectField } from '../types/SingleSelectField';
import { UserField } from '../types/UserField';
import { UserMultiplicity } from '../types/UserMultiplicity';
import { SetFieldValueSpecFactoryVisitor } from './SetFieldValueSpecFactoryVisitor';

const createFieldId = (seed: string) =>
  FieldId.create(`fld${seed.padEnd(16, '0').slice(0, 16)}`)._unsafeUnwrap();
const createFieldName = (name: string) => FieldName.create(name)._unsafeUnwrap();

const options = [SelectOption.create({ id: 'opt1', name: 'One', color: 'red' })._unsafeUnwrap()];
const createSingleSelect = () =>
  SingleSelectField.create({
    id: createFieldId('s'),
    name: createFieldName('Status'),
    options,
  })._unsafeUnwrap();
const createMultipleSelect = () =>
  MultipleSelectField.create({
    id: createFieldId('m'),
    name: createFieldName('Tags'),
    options,
  })._unsafeUnwrap();

describe('SetFieldValueSpecFactoryVisitor', () => {
  describe('visitButtonField', () => {
    const field = ButtonField.create({
      id: createFieldId('a'),
      name: createFieldName('Action'),
    })._unsafeUnwrap();

    it('persists validated button counts', () => {
      const visitor = new SetFieldValueSpecFactoryVisitor({ count: 3 });
      const spec = field.accept(visitor)._unsafeUnwrap();
      expect(spec).toBeInstanceOf(SetButtonValueSpec);
      expect((spec as SetButtonValueSpec).value.toValue()).toEqual({ count: 3 });
    });
  });

  describe('values from the storage of a select', () => {
    it.each([
      ['singleSelect', createSingleSelect(), 'opt1'],
      ['multipleSelect', createMultipleSelect(), ['opt1', 'One']],
    ])('marks those of a %s, and no others', (_type, field, value) => {
      const specOf = (visitor: SetFieldValueSpecFactoryVisitor) =>
        field.accept(visitor)._unsafeUnwrap() as
          | SetSingleSelectValueSpec
          | SetMultipleSelectValueSpec;
      const stored = specOf(new SetFieldValueSpecFactoryVisitor(value, { stored: true }));
      expect(stored.stored).toBe(true);
      expect(stored.value.toValue()).toEqual(value);
      expect(specOf(new SetFieldValueSpecFactoryVisitor(value)).stored).toBe(false);
    });
  });

  // v1 stores "empty" inputs as null: "" (text, selects), false (checkbox) and []
  // (multi-value fields). v2 must produce the same stored value (T6520).
  describe('empty value normalization (v1 parity)', () => {
    it('normalizes "" to null for singleLineText', () => {
      const field = SingleLineTextField.create({
        id: createFieldId('t'),
        name: createFieldName('Title'),
      })._unsafeUnwrap();
      const spec = field
        .accept(new SetFieldValueSpecFactoryVisitor(''))
        ._unsafeUnwrap() as SetSingleLineTextValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('keeps non-empty text as-is for singleLineText', () => {
      const field = SingleLineTextField.create({
        id: createFieldId('t'),
        name: createFieldName('Title'),
      })._unsafeUnwrap();
      const spec = field
        .accept(new SetFieldValueSpecFactoryVisitor('hello'))
        ._unsafeUnwrap() as SetSingleLineTextValueSpec;
      expect(spec.value.toValue()).toBe('hello');
    });

    it('normalizes "" to null for longText', () => {
      const field = LongTextField.create({
        id: createFieldId('n'),
        name: createFieldName('Notes'),
      })._unsafeUnwrap();
      const spec = field
        .accept(new SetFieldValueSpecFactoryVisitor(''))
        ._unsafeUnwrap() as SetLongTextValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('normalizes false to null for checkbox', () => {
      const field = CheckboxField.create({
        id: createFieldId('c'),
        name: createFieldName('Done'),
      })._unsafeUnwrap();
      const spec = field
        .accept(new SetFieldValueSpecFactoryVisitor(false))
        ._unsafeUnwrap() as SetCheckboxValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('keeps true as-is for checkbox', () => {
      const field = CheckboxField.create({
        id: createFieldId('c'),
        name: createFieldName('Done'),
      })._unsafeUnwrap();
      const spec = field
        .accept(new SetFieldValueSpecFactoryVisitor(true))
        ._unsafeUnwrap() as SetCheckboxValueSpec;
      expect(spec.value.toValue()).toBe(true);
    });

    it('normalizes "" to null for singleSelect', () => {
      const spec = createSingleSelect()
        .accept(new SetFieldValueSpecFactoryVisitor(''))
        ._unsafeUnwrap() as SetSingleSelectValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it.each([[[]], ['']])('normalizes %j to null for multipleSelect', (value) => {
      const spec = createMultipleSelect()
        .accept(new SetFieldValueSpecFactoryVisitor(value))
        ._unsafeUnwrap() as SetMultipleSelectValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('normalizes [] to null for attachment', () => {
      const field = AttachmentField.create({
        id: createFieldId('f'),
        name: createFieldName('Files'),
      })._unsafeUnwrap();
      const spec = field
        .accept(new SetFieldValueSpecFactoryVisitor([]))
        ._unsafeUnwrap() as SetAttachmentValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('normalizes [] to null for multi-value user', () => {
      const field = UserField.create({
        id: createFieldId('u'),
        name: createFieldName('Team'),
        isMultiple: UserMultiplicity.multiple(),
      })._unsafeUnwrap();
      const spec = field
        .accept(new SetFieldValueSpecFactoryVisitor([]))
        ._unsafeUnwrap() as SetUserValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });

    it('normalizes [] to null for link', () => {
      const config = LinkFieldConfig.create({
        relationship: 'manyMany',
        foreignTableId: 'tbl' + 'x'.repeat(16),
        lookupFieldId: 'fld' + 'y'.repeat(16),
        isOneWay: true,
      })._unsafeUnwrap();
      const field = LinkField.create({
        id: createFieldId('l'),
        name: createFieldName('Related'),
        config,
      })._unsafeUnwrap();
      const spec = field
        .accept(new SetFieldValueSpecFactoryVisitor([]))
        ._unsafeUnwrap() as SetLinkValueSpec;
      expect(spec.value.isNull()).toBe(true);
    });
  });
});
