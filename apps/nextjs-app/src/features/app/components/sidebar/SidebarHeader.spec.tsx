import enCommon from '@teable/common-i18n/src/locales/en/common.json';
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@/test-utils';
import { SidebarHeader } from './SidebarHeader';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      key === 'common:actions.collapseSidebar' ? enCommon.actions.collapseSidebar : key,
  }),
}));

describe('SidebarHeader', () => {
  it('exposes an accessible name on the collapse sidebar button', () => {
    render(<SidebarHeader headerLeft={<span>Header</span>} onExpand={vi.fn()} />);

    expect(
      screen.getByRole('button', { name: enCommon.actions.collapseSidebar })
    ).toBeInTheDocument();
  });
});
