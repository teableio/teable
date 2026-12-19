import enTable from '@teable/common-i18n/src/locales/en/table.json';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test-utils';
import { ExpandViewList } from './ExpandViewList';

vi.mock('@teable/sdk/hooks', () => ({
  useIsReadOnlyPreview: () => false,
  useTablePermission: () => ({ 'view|delete': false, 'view|update': false }),
  useViewId: () => 'viw1',
  useViews: () => [],
}));

vi.mock('@/features/app/hooks/useCompactResourceChrome', () => ({
  useCompactResourceChrome: () => false,
}));

vi.mock('../../../hooks/useBaseResource', () => ({
  useBaseResource: () => ({ tableId: 'tbl1' }),
}));

vi.mock('../../../hooks/useResourceNavigation', () => ({
  useNavigateToView: () => vi.fn(),
}));

vi.mock('../../space/usePinMap', () => ({
  usePinMap: () => ({}),
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => (key === 'table:view.viewList' ? enTable.view.viewList : key),
  }),
}));

describe('ExpandViewList', () => {
  it('exposes an accessible name on the default view list button', () => {
    render(<ExpandViewList />);

    expect(screen.getByRole('button', { name: enTable.view.viewList })).toBeInTheDocument();
  });
});
