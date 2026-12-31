import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen, within } from '@/test-utils';
import { BannedEmailDomains } from './BannedEmailDomains';

vi.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const buildDomains = (count: number) =>
  Array.from({ length: count }, (_, index) => `domain${index + 1}.com`);

const listedDomains = (container: HTMLElement = document.body) =>
  within(container)
    .getAllByRole('button', { name: /^actions\.delete / })
    .map((button) => button.getAttribute('aria-label')?.replace('actions.delete ', ''));

describe('BannedEmailDomains', () => {
  it('shows the newest domains inline and every domain in the popover', () => {
    render(<BannedEmailDomains bannedEmailDomains={buildDomains(20)} onChange={vi.fn()} />);
    expect(listedDomains()).toEqual(buildDomains(20).reverse().slice(0, 8));

    fireEvent.click(screen.getByRole('button', { name: 'commandPalette.showAll (20)' }));
    expect(listedDomains(screen.getByRole('dialog'))).toEqual(buildDomains(20).reverse());
  });

  it('searches the popover and removes a match without dropping the rest', () => {
    const onChange = vi.fn();
    render(<BannedEmailDomains bannedEmailDomains={buildDomains(20)} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'commandPalette.showAll (20)' }));

    const popover = screen.getByRole('dialog');
    const search = within(popover).getByRole('textbox', { name: 'actions.search' });
    fireEvent.change(search, { target: { value: ' DOMAIN3. ' } });
    expect(listedDomains(popover)).toEqual(['domain3.com']);

    fireEvent.click(within(popover).getByRole('button', { name: 'actions.delete domain3.com' }));
    expect(onChange).toHaveBeenLastCalledWith(
      buildDomains(20).filter((domain) => domain !== 'domain3.com')
    );
    expect(within(popover).getByText('noResult')).toBeInTheDocument();
  });

  it('offers no toggle when every domain already fits', () => {
    render(<BannedEmailDomains bannedEmailDomains={buildDomains(8)} onChange={vi.fn()} />);
    expect(listedDomains()).toHaveLength(8);
    expect(screen.queryByRole('button', { name: /showAll/ })).not.toBeInTheDocument();
  });

  it('keeps the hidden domains when adding or removing while collapsed', () => {
    const onChange = vi.fn();
    render(<BannedEmailDomains bannedEmailDomains={buildDomains(20)} onChange={onChange} />);

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'new.com' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith([...buildDomains(20), 'new.com']);
    expect(listedDomains()[0]).toBe('new.com');

    fireEvent.click(screen.getByRole('button', { name: 'actions.delete new.com' }));
    expect(onChange).toHaveBeenLastCalledWith(buildDomains(20));
  });

  it('points out domains that are already banned and adds only the new ones', () => {
    const onChange = vi.fn();
    render(<BannedEmailDomains bannedEmailDomains={buildDomains(20)} onChange={onChange} />);

    const input = screen.getByRole('textbox');
    const hint = 'admin.setting.bannedEmailDomainsDuplicate';
    fireEvent.change(input, { target: { value: 'Domain2.com' } });
    expect(screen.getByText(hint)).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(input).toHaveValue('domain2.com');

    fireEvent.change(input, { target: { value: 'domain2.com new.com' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenLastCalledWith([...buildDomains(20), 'new.com']);
    expect(input).toHaveValue('domain2.com');

    fireEvent.change(input, { target: { value: '' } });
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
  });

  it('does not ban a removed domain again from the text left in the input', () => {
    const onChange = vi.fn();
    render(<BannedEmailDomains bannedEmailDomains={buildDomains(3)} onChange={onChange} />);

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'domain1.com domain2.com' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByRole('button', { name: 'actions.delete domain2.com' }));
    expect(input).toHaveValue('domain1.com');

    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(['domain1.com', 'domain3.com']);
  });

  it('matches stored domains in any letter case', () => {
    const onChange = vi.fn();
    render(<BannedEmailDomains bannedEmailDomains={['Example.com']} onChange={onChange} />);

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'example.com' } });
    expect(screen.getByText('admin.setting.bannedEmailDomainsDuplicate')).toBeInTheDocument();
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'actions.delete Example.com' }));
    expect(input).toHaveValue('');
  });

  it('reports a stored invalid entry as invalid instead of repeating it', () => {
    render(<BannedEmailDomains bannedEmailDomains={['cn']} onChange={vi.fn()} />);

    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'cn' } });
    expect(screen.queryByText('admin.setting.bannedEmailDomainsDuplicate')).toBeNull();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).toHaveValue('cn');
    expect(screen.getByText('admin.setting.bannedEmailDomainsInvalid')).toBeInTheDocument();
  });

  it.each(['a.com', '@A.COM'])(
    'replaces %s with the next domain typed after Enter',
    async (text) => {
      const user = userEvent.setup();
      const onChange = vi.fn();
      render(<BannedEmailDomains bannedEmailDomains={['a.com']} onChange={onChange} />);

      await user.click(screen.getByRole('textbox'));
      await user.keyboard(`${text}{Enter}`);
      expect(screen.getByRole('textbox')).toHaveValue('a.com');
      expect(screen.getByText('admin.setting.bannedEmailDomainsDuplicate')).toBeInTheDocument();

      await user.keyboard('b.com{Enter}');
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenLastCalledWith(['a.com', 'b.com']);
    }
  );

  it('replaces the duplicate left after a mixed entry with the next pasted domain', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<BannedEmailDomains bannedEmailDomains={['a.com']} onChange={onChange} />);

    await user.click(screen.getByRole('textbox'));
    await user.keyboard('a.com b.com{Enter}');
    await user.paste('c.com');
    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenLastCalledWith(['a.com', 'b.com', 'c.com']);
  });

  it('keeps an invalid entry editable after Enter', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<BannedEmailDomains bannedEmailDomains={['a.com']} onChange={onChange} />);

    await user.click(screen.getByRole('textbox'));
    await user.keyboard('b{Enter}.com{Enter}');
    expect(onChange).toHaveBeenLastCalledWith(['a.com', 'b.com']);
  });

  it('keeps only the unfinished domain when a duplicate is entered with it', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<BannedEmailDomains bannedEmailDomains={['a.com']} onChange={onChange} />);

    await user.click(screen.getByRole('textbox'));
    await user.keyboard('a.com b{Enter}');
    expect(screen.getByRole('textbox')).toHaveValue('b');

    await user.keyboard('.com{Enter}');
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(['a.com', 'b.com']);
    expect(screen.getByRole('textbox')).toHaveValue('');
  });
});
