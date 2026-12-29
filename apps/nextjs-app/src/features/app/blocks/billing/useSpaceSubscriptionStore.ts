import type { BillingProductLevel, RecurringIntervalType } from '@teable/openapi';
import { create } from 'zustand';

interface ISpaceSubscriptionState {
  subscribeLevel?: BillingProductLevel;
  billing?: RecurringIntervalType;
  closeModal: () => void;
  openModal: (subscribeLevel: BillingProductLevel, billing?: RecurringIntervalType) => void;
}

export const useSpaceSubscriptionStore = create<ISpaceSubscriptionState>((set) => ({
  closeModal: () => set({ subscribeLevel: undefined, billing: undefined }),
  openModal: (subscribeLevel, billing) => set({ subscribeLevel, billing }),
}));
