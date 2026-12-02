import { z } from '../zod';

export const creditSummaryVoSchema = z.object({
  amount: z.number(),
  usedAmount: z.number(),
  leftAmount: z.number(),
  periodStart: z.string().meta({
    description: 'Start of the credit window, ISO 8601 in UTC, inclusive',
  }),
  periodEnd: z.string().meta({
    description: 'End of the credit window, ISO 8601 in UTC, exclusive',
  }),
});

export type ICreditSummaryVo = z.infer<typeof creditSummaryVoSchema>;

export const addonCreditSchema = z.object({
  amount: z.number(),
  // Nominal monthly package size; `amount` is the window-effective
  // capacity, which the add-on's own month/period caps can move to
  // either side of it.
  packageAmount: z.number(),
  // Occupied share of the current grant for active add-ons (month
  // spend or period-cap carryover); plain window spend for inactive.
  coveredAmount: z.number(),
  remainingAmount: z.number(),
  // Next refill (or renewal) instant; absent on orphan coverage rows.
  resetTime: z.string().optional(),
  // When the add-on stops: set on ended add-ons, and on active ones cancelled
  // before their next refill.
  endTime: z.string().optional(),
  isActive: z.boolean(),
});

export type IAddonCreditVo = z.infer<typeof addonCreditSchema>;
