import type { ComponentProps } from 'react';
import { act } from 'react';
import { vi } from 'vitest';
import { fireEvent, render, screen } from '@/test-utils';
import { SelectionActionProgressDialog } from './SelectionActionProgressDialog';

type IDialogProps = ComponentProps<typeof SelectionActionProgressDialog>;

const successProps: IDialogProps = {
  open: true,
  mode: 'progress',
  progress: null,
  summary: { totalCount: 2, completedCount: 2, completedRecordIds: ['rec1', 'rec2'] },
  errors: [],
  status: 'success',
  config: {
    confirmTitleKey: 'confirmTitle',
    confirmDescriptionKey: 'confirmDescription',
    confirmActionKey: 'confirmAction',
    runningTitleKey: 'runningTitle',
    successTitleKey: 'successTitle',
    failedTitleKey: 'failedTitle',
    completedWithIssuesTitleKey: 'issuesTitle',
    issuesDescriptionKey: 'issuesDescription',
    runningDescriptionKeys: { preparing: 'preparing', processing: 'processing' },
    streamKeyPrefix: 'stream',
  },
};

const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

describe('SelectionActionProgressDialog auto-dismiss', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes 3 seconds after success while the parent keeps re-rendering with a new callback', () => {
    const calls: string[] = [];
    // A new inline function on every render, as the grid passes it.
    const dialog = (render: string) => (
      <SelectionActionProgressDialog
        {...successProps}
        onOpenChange={(open) => calls.push(`${render}:${open}`)}
      />
    );
    const { rerender } = render(dialog('initial'));

    advance(1000);
    rerender(dialog('first'));
    advance(1000);
    rerender(dialog('second'));
    advance(999);
    expect(calls).toEqual([]);

    advance(1);
    expect(calls).toEqual(['second:false']);

    rerender(dialog('third'));
    advance(10000);
    expect(calls).toEqual(['second:false']);
  });

  it('closes 3 seconds after success without a re-render', () => {
    const onOpenChange = vi.fn();
    render(<SelectionActionProgressDialog {...successProps} onOpenChange={onOpenChange} />);

    advance(2999);
    expect(onOpenChange).not.toHaveBeenCalled();

    advance(1);
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each<[string, Partial<IDialogProps>]>([
    ['error', { status: 'error' }],
    ['partial', { status: 'partial' }],
    ['running', { status: 'running', summary: null }],
    ['confirm', { mode: 'confirm' }],
  ])('stays open in the %s state', (_, props) => {
    const onOpenChange = vi.fn();
    render(
      <SelectionActionProgressDialog {...successProps} {...props} onOpenChange={onOpenChange} />
    );

    advance(10000);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('does not close again after a manual close, and gives the next success its own 3 seconds', () => {
    const onOpenChange = vi.fn();
    const dialog = (open: boolean) => (
      <SelectionActionProgressDialog {...successProps} open={open} onOpenChange={onOpenChange} />
    );
    const { rerender } = render(dialog(true));

    advance(2000);
    fireEvent.click(screen.getByRole('button', { name: 'common:actions.close' }));
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    rerender(dialog(false));
    advance(10000);
    expect(onOpenChange).toHaveBeenCalledTimes(1);

    rerender(dialog(true));
    advance(2999);
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    advance(1);
    expect(onOpenChange).toHaveBeenCalledTimes(2);
  });

  it('does not call back after unmount', () => {
    const onOpenChange = vi.fn();
    const { unmount } = render(
      <SelectionActionProgressDialog {...successProps} onOpenChange={onOpenChange} />
    );

    advance(2000);
    unmount();
    advance(10000);
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
