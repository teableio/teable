import { FieldType, type IFieldVo } from '@teable/core';
import type * as OpenApi from '@teable/openapi';
import { getFields } from '@teable/openapi';
import type * as SdkComponents from '@teable/sdk/components';
import type * as SdkHooks from '@teable/sdk/hooks';
import { render, screen } from '@/test-utils';
import { MoreLinkOptions } from './MoreLinkOptions';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count: number }) => (options ? `${key} ${options.count}` : key),
  }),
}));

vi.mock('@teable/openapi', async (importOriginal) => ({
  ...(await importOriginal<typeof OpenApi>()),
  getFields: vi.fn(),
}));

vi.mock('@teable/sdk/hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof SdkHooks>()),
  useTableId: () => 'tblSelf',
}));

vi.mock('@teable/sdk/components', async (importOriginal) => ({
  ...(await importOriginal<typeof SdkComponents>()),
  FieldSelector: () => null,
  FilterWithTable: () => null,
  ViewSelect: () => null,
  HideFieldsBase: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useFieldFilterLinkContext: () => undefined,
}));

const fields = ['Name', 'Status', 'Size'].map((name, index) => ({
  id: `fld${name}`,
  name,
  type: FieldType.SingleLineText,
  options: {},
  isPrimary: index === 0,
})) as IFieldVo[];

describe('MoreLinkOptions', () => {
  it.each([
    ['the fields listed', ['fldName', 'fldStatus'], 2],
    ['not a listed field deleted since', ['fldName', 'fldGone'], 1],
    ['the primary field when the list leaves it out', ['fldStatus'], 2],
    ['only the primary field when every listed field is gone', ['fldGone'], 1],
  ])('counts %s as shown', async (_what, visibleFieldIds, count) => {
    vi.mocked(getFields).mockResolvedValue({ data: fields } as never);
    render(<MoreLinkOptions foreignTableId="tblForeign" visibleFieldIds={visibleFieldIds} />);

    expect(
      await screen.findByText(`sdk:hidden.configLabel_other_visible ${count}`)
    ).toBeInTheDocument();
  });

  it('counts nothing when the link lists no field', async () => {
    vi.mocked(getFields).mockResolvedValue({ data: fields } as never);
    render(<MoreLinkOptions foreignTableId="tblForeign" visibleFieldIds={null} />);

    expect(await screen.findByText('sdk:hidden.label')).toBeInTheDocument();
  });
});
