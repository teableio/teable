import enTable from '@teable/common-i18n/src/locales/en/table.json';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test-utils';
import { PersonalViewSwitch } from './PersonalViewSwitch';

vi.mock('@teable/sdk/hooks', () => ({
  useView: () => ({ isLocked: false }),
  useTablePermission: () => ({ 'view|update': true }),
  usePersonalView: () => ({
    isPersonalView: false,
    openPersonalView: vi.fn(),
    closePersonalView: vi.fn(),
    syncViewProperties: vi.fn(),
  }),
}));

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      key === 'table:toolbar.others.personalView.personal'
        ? enTable.toolbar.others.personalView.personal
        : key,
  }),
}));

describe('PersonalViewSwitch', () => {
  it('associates the visible Personal label with the switch', () => {
    render(<PersonalViewSwitch />);

    expect(screen.getByRole('switch', { name: 'Personal' })).toBeInTheDocument();
  });
});
