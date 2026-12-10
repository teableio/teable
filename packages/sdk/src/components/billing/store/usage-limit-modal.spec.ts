import { HttpErrorCode } from '@teable/core';
import {
  openUpgradeModalForStatus402,
  openUsageLimitModalFromError,
  UsageLimitModalType,
  UsageLimitTrigger,
  useUsageLimitModalStore,
} from './usage-limit-modal';

const rowLimitError = {
  status: 402,
  code: HttpErrorCode.PAYMENT_REQUIRED,
  message: 'Exceed the maximum number of rows',
  data: { feature: 'maxRows', limit: 1000, current: 1000 },
};

describe('usage-limit modal trigger', () => {
  beforeEach(() => {
    useUsageLimitModalStore.getState().toggleModal(false);
  });

  it('records the server limit as the trigger of a 402, apart from the reason', () => {
    openUsageLimitModalFromError(rowLimitError);
    const state = useUsageLimitModalStore.getState();
    expect(state.modalType).toBe(UsageLimitModalType.Upgrade);
    expect(state.trigger).toEqual({
      trigger: UsageLimitTrigger.Server402,
      feature: 'maxRows',
      limit: 1000,
      current: 1000,
    });
    expect(state.reason?.message).toBe('Exceed the maximum number of rows');
  });

  it('records a 460 as a server_460 trigger', () => {
    openUsageLimitModalFromError({ status: 460, data: { feature: 'seats' } });
    expect(useUsageLimitModalStore.getState().trigger).toMatchObject({
      trigger: UsageLimitTrigger.Server460,
      feature: 'seats',
    });
  });

  it('opens with the trigger it is given and drops it on closeModal', () => {
    const trigger = { trigger: UsageLimitTrigger.UpgradeBadge, feature: 'archiveEnable' };
    useUsageLimitModalStore.getState().openModal(UsageLimitModalType.Upgrade, null, trigger);
    expect(useUsageLimitModalStore.getState()).toMatchObject({
      modalOpen: true,
      reason: null,
      trigger,
    });
    useUsageLimitModalStore.getState().closeModal();
    expect(useUsageLimitModalStore.getState()).toMatchObject({ modalOpen: false, trigger: null });
  });

  it('drops the trigger when the modal closes', () => {
    openUsageLimitModalFromError(rowLimitError);
    useUsageLimitModalStore.getState().toggleModal(false);
    expect(useUsageLimitModalStore.getState().trigger).toBeNull();
  });

  it('keeps the trigger of an upload 402 that already opened the modal from the full error', () => {
    openUsageLimitModalFromError({
      status: 402,
      data: { feature: 'maxSizeAttachments', limit: 10, current: 10 },
    });
    openUpgradeModalForStatus402();
    expect(useUsageLimitModalStore.getState().trigger).toEqual({
      trigger: UsageLimitTrigger.Server402,
      feature: 'maxSizeAttachments',
      limit: 10,
      current: 10,
    });
  });

  it('still records a server_402 trigger when only the status code is known', () => {
    openUpgradeModalForStatus402();
    const state = useUsageLimitModalStore.getState();
    expect(state.modalOpen).toBe(true);
    expect(state.reason).toBeNull();
    expect(state.trigger).toEqual({ trigger: UsageLimitTrigger.Server402 });
  });
});
