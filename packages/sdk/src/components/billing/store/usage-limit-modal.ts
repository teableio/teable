import type { ICustomHttpExceptionData, IHttpError, ILocalization } from '@teable/core';
import { HttpErrorCode } from '@teable/core';
import { create } from 'zustand';

export enum UsageLimitModalType {
  Upgrade = 'upgrade',
  User = 'user',
  CreditInsufficient = 'credit_insufficient',
}

/**
 * Why the usage-limit modal opened: which plan feature was exceeded and the
 * usage numbers, extracted from the backend error envelope so the modal can
 * tell the user what they ran into instead of only showing plan cards.
 */
export interface IUsageLimitReason {
  feature?: string;
  limit?: number;
  current?: number;
  /** Rows the rejected operation attempted to add (e.g. a bulk paste). */
  increment?: number;
  message?: string;
  localization?: ILocalization;
}

export const extractUsageLimitReason = (error: unknown): IUsageLimitReason | null => {
  if (error == null || typeof error !== 'object') return null;
  const { message, data } = error as IHttpError;
  const { feature, limit, current, increment, localization } = ((typeof data === 'object' &&
    data) ||
    {}) as {
    feature?: unknown;
    limit?: unknown;
    current?: unknown;
    increment?: unknown;
  } & ICustomHttpExceptionData;

  const reason: IUsageLimitReason = {
    ...(typeof feature === 'string' ? { feature } : {}),
    ...(typeof limit === 'number' ? { limit } : {}),
    ...(typeof current === 'number' ? { current } : {}),
    ...(typeof increment === 'number' ? { increment } : {}),
    ...(typeof message === 'string' && message ? { message } : {}),
    ...(localization ? { localization } : {}),
  };
  return Object.keys(reason).length ? reason : null;
};

/** What opened the usage-limit modal. */
export enum UsageLimitTrigger {
  /**
   * The server refused an action for a plan limit, feature gate or credits (HTTP 402, or
   * the same error inside a stream), whether the modal opened on the error itself or from
   * the upgrade button shown with it.
   */
  Server402 = 'server_402',
  /** A request was rejected with HTTP 460 (seats / instance user cap). */
  Server460 = 'server_460',
  /**
   * The user clicked a feature gated by the plan, or its upgrade badge; nothing was sent
   * to the server.
   */
  UpgradeBadge = 'upgrade_badge',
  /** A credit-exhaustion notification arrived over realtime. */
  CreditNotification = 'credit_notification',
}

/**
 * Where the modal came from, for the paywall-view analytics event only. Kept
 * apart from `reason` on purpose: a reason carrying a message renders the
 * explanation banner, so analytics context must never be written there.
 */
export interface IUsageLimitTriggerInfo {
  trigger: UsageLimitTrigger;
  /** Limit that stopped the user: the server's `data.feature`, or the clicked badge's feature. */
  feature?: string;
  limit?: number;
  current?: number;
}

export const getUsageLimitTriggerFromError = (
  trigger: UsageLimitTrigger,
  error: unknown
): IUsageLimitTriggerInfo => {
  const { feature, limit, current } = extractUsageLimitReason(error) ?? {};
  return { trigger, feature, limit, current };
};

/**
 * Open the usage-limit modal when the error is a billing 402 or user-limit 460.
 * Returns true when the error was handled. Shared by the react-query global
 * onError and request paths that bypass react-query entirely (e.g. the
 * attachment upload manager, which calls the signature API with raw axios).
 */
export const openUsageLimitModalFromError = (error: unknown): boolean => {
  if (error == null || typeof error !== 'object') return false;
  const { status, code } = error as IHttpError;
  if (status === 402) {
    // Credit exhaustion opens the purchase-credits modal; other 402s (plan
    // limits, PAYMENT_REQUIRED) keep the plan-upgrade modal.
    const modalType =
      code === HttpErrorCode.CREDIT_LIMIT_EXCEEDED
        ? UsageLimitModalType.CreditInsufficient
        : UsageLimitModalType.Upgrade;
    useUsageLimitModalStore.setState({
      modalType,
      modalOpen: true,
      reason: extractUsageLimitReason(error),
      trigger: getUsageLimitTriggerFromError(UsageLimitTrigger.Server402, error),
    });
    return true;
  }
  if (status === 460) {
    useUsageLimitModalStore.setState({
      modalType: UsageLimitModalType.User,
      modalOpen: true,
      reason: extractUsageLimitReason(error),
      trigger: getUsageLimitTriggerFromError(UsageLimitTrigger.Server460, error),
    });
    return true;
  }
  return false;
};

/**
 * Open the upgrade modal for a 402 known only by its status code (attachment
 * upload callbacks). When the signature request already opened the modal from
 * the full error, keep that trigger: it carries the server's limit feature.
 */
export const openUpgradeModalForStatus402 = () => {
  useUsageLimitModalStore.setState((state) => ({
    modalType: UsageLimitModalType.Upgrade,
    modalOpen: true,
    trigger: state.trigger ?? { trigger: UsageLimitTrigger.Server402 },
  }));
};

interface IUsageLimitModalState {
  modalType: UsageLimitModalType;
  modalOpen: boolean;
  reason: IUsageLimitReason | null;
  trigger: IUsageLimitTriggerInfo | null;

  openModal: (
    modalType: UsageLimitModalType,
    reason?: IUsageLimitReason | null,
    trigger?: IUsageLimitTriggerInfo | null
  ) => void;
  closeModal: () => void;
  toggleModal: (open: boolean) => void;
}

export const useUsageLimitModalStore = create<IUsageLimitModalState>((set) => ({
  modalType: UsageLimitModalType.Upgrade,
  modalOpen: false,
  reason: null,
  trigger: null,
  openModal: (
    modalType: UsageLimitModalType,
    reason: IUsageLimitReason | null = null,
    trigger: IUsageLimitTriggerInfo | null = null
  ) => {
    set((state) => {
      return {
        ...state,
        modalType,
        modalOpen: true,
        reason,
        trigger,
      };
    });
  },
  closeModal: () => {
    set((state) => {
      return {
        ...state,
        modalOpen: false,
        reason: null,
        trigger: null,
      };
    });
  },
  toggleModal: (open: boolean) => {
    set((state) => {
      return {
        ...state,
        modalOpen: open,
        // Drop the stale reason and trigger on close so the next open (e.g.
        // from a feature-gate badge) doesn't carry an unrelated explanation.
        ...(open ? {} : { reason: null, trigger: null }),
      };
    });
  },
}));
