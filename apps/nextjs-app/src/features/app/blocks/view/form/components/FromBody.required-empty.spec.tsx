import { FieldType } from '@teable/core';
import type * as SdkHooks from '@teable/sdk/hooks';
import type { IFieldInstance } from '@teable/sdk/model';
import { fireEvent, render, screen, waitFor } from '@/test-utils';
import { FormBody } from './FromBody';

const sdkHooks = vi.hoisted(() => ({
  useFields: vi.fn(),
  useView: vi.fn(),
  useTableId: vi.fn(),
}));

// What the stand-in editor reports on its next change, per field id.
const nextAnswer = vi.hoisted(() => ({ current: {} as Record<string, unknown> }));

vi.mock('@teable/sdk/hooks', async (importOriginal) => {
  const actual = await importOriginal<typeof SdkHooks>();
  return {
    ...actual,
    useFields: sdkHooks.useFields,
    useView: sdkHooks.useView,
    useTableId: sdkHooks.useTableId,
  };
});

vi.mock('@/features/app/hooks/usePreviewUrl', () => ({
  usePreviewUrl: () => (path: string) => path,
}));

vi.mock('next/router', () => ({ useRouter: () => ({ query: {} }) }));

vi.mock('./FormField', () => ({
  FormField: ({
    field,
    errors,
    onChange,
  }: {
    field: IFieldInstance;
    errors: Set<string>;
    onChange: (value: unknown) => void;
  }) => (
    <button
      data-testid={`form-field-${field.id}`}
      data-error={String(errors.has(field.id))}
      onClick={() => onChange(nextAnswer.current[field.id])}
    />
  ),
}));

const TABLE_ID = 'tblRequiredEmptyForm';
const VIEW_ID = 'viwRequiredEmptyForm';
const TAGS_FIELD_ID = 'fldRequiredEmptyTags';
const TITLE_FIELD_ID = 'fldRequiredEmptyTitle';

const buildField = (id: string, type: FieldType): IFieldInstance =>
  ({
    id,
    name: id,
    type,
    isComputed: false,
    isLookup: false,
    isConditionalLookup: false,
    notNull: false,
    options: {},
  }) as unknown as IFieldInstance;

const renderForm = (required: boolean) => {
  sdkHooks.useTableId.mockReturnValue(TABLE_ID);
  sdkHooks.useFields.mockReturnValue([
    buildField(TITLE_FIELD_ID, FieldType.SingleLineText),
    buildField(TAGS_FIELD_ID, FieldType.MultipleSelect),
  ]);
  sdkHooks.useView.mockReturnValue({
    id: VIEW_ID,
    name: 'Form',
    description: '',
    columnMeta: {
      [TITLE_FIELD_ID]: { visible: true, required },
      [TAGS_FIELD_ID]: { visible: true, required },
    },
    options: { submitLabel: 'submit' },
  });
  const submit = vi.fn().mockResolvedValue(undefined);
  render(<FormBody submit={submit} />);
  return submit;
};

const answer = (fieldId: string, value: unknown) => {
  nextAnswer.current[fieldId] = value;
  fireEvent.click(screen.getByTestId(`form-field-${fieldId}`));
};

const clickSubmit = () => fireEvent.click(screen.getByRole('button', { name: 'submit' }));

describe('FormBody required field with a cleared answer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    nextAnswer.current = {};
    window.localStorage.clear();
  });

  it('blocks a required multiple select that was filled in and cleared again', () => {
    const submit = renderForm(true);
    answer(TITLE_FIELD_ID, 'title');
    answer(TAGS_FIELD_ID, ['Red']);
    answer(TAGS_FIELD_ID, []);

    clickSubmit();

    expect(submit).not.toHaveBeenCalled();
    expect(screen.getByTestId(`form-field-${TAGS_FIELD_ID}`)).toHaveAttribute('data-error', 'true');
    expect(screen.getByTestId(`form-field-${TITLE_FIELD_ID}`)).toHaveAttribute(
      'data-error',
      'false'
    );
  });

  it('blocks a required text that holds only spaces', () => {
    const submit = renderForm(true);
    answer(TAGS_FIELD_ID, ['Red']);
    answer(TITLE_FIELD_ID, '');

    clickSubmit();

    expect(submit).not.toHaveBeenCalled();
    expect(screen.getByTestId(`form-field-${TITLE_FIELD_ID}`)).toHaveAttribute(
      'data-error',
      'true'
    );
  });

  it('keeps the error on a field until it holds a value', () => {
    const submit = renderForm(true);
    answer(TITLE_FIELD_ID, 'title');
    clickSubmit();
    expect(screen.getByTestId(`form-field-${TAGS_FIELD_ID}`)).toHaveAttribute('data-error', 'true');

    answer(TAGS_FIELD_ID, []);
    expect(screen.getByTestId(`form-field-${TAGS_FIELD_ID}`)).toHaveAttribute('data-error', 'true');

    answer(TAGS_FIELD_ID, ['Red']);
    expect(screen.getByTestId(`form-field-${TAGS_FIELD_ID}`)).toHaveAttribute(
      'data-error',
      'false'
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it('submits a cleared answer when the field is not required', async () => {
    const submit = renderForm(false);
    answer(TAGS_FIELD_ID, ['Red']);
    answer(TAGS_FIELD_ID, []);

    clickSubmit();

    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  });
});
