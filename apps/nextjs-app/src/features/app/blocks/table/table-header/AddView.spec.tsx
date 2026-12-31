import enTable from '@teable/common-i18n/src/locales/en/table.json';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test-utils';
import { AddView } from './AddView';

vi.mock('@teable/sdk', () => ({
  useViews: () => [],
}));

vi.mock('@teable/sdk/hooks', () => ({
  useTablePermission: () => ({ 'view|create': true }),
}));

vi.mock('../../view/list/useAddView', () => ({
  useAddView: () => vi.fn(),
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => (key === 'table:view.addView' ? enTable.view.addView : key),
  }),
}));

describe('AddView', () => {
  it('exposes an accessible name on the default icon-only add view button', () => {
    render(<AddView />);

    expect(screen.getByRole('button', { name: enTable.view.addView })).toBeInTheDocument();
  });
});
