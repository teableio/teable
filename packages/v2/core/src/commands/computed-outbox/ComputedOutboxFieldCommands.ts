import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';
import { z } from 'zod';

import { domainError, type DomainError } from '../../domain/shared/DomainError';
import { PublicCommand } from '../PublicCommand';

const targetIdSchema = z.string().trim().min(1).max(128);
const fieldIdSchema = z.string().trim().min(1).max(128);
const reasonSchema = z.string().trim().max(500).optional();

export const pauseComputedOutboxFieldInputSchema = z.object({
  targetId: targetIdSchema,
  fieldId: fieldIdSchema,
  reason: reasonSchema,
  durationMinutes: z.coerce.number().int().min(1).max(120).optional(),
});
export type IPauseComputedOutboxFieldCommandInput = z.input<
  typeof pauseComputedOutboxFieldInputSchema
>;

export class PauseComputedOutboxFieldCommand extends PublicCommand {
  private constructor(
    readonly targetId: string,
    readonly fieldId: string,
    readonly reason: string | undefined,
    readonly durationMinutes: number | undefined
  ) {
    super();
  }

  static create(raw: unknown): Result<PauseComputedOutboxFieldCommand, DomainError> {
    const parsed = pauseComputedOutboxFieldInputSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        domainError.validation({ message: 'Invalid PauseComputedOutboxFieldCommand input' })
      );
    }
    return ok(
      new PauseComputedOutboxFieldCommand(
        parsed.data.targetId,
        parsed.data.fieldId,
        parsed.data.reason,
        parsed.data.durationMinutes
      )
    );
  }
}

export const cancelComputedOutboxFieldInputSchema = z.object({
  targetId: targetIdSchema,
  fieldId: fieldIdSchema,
  reason: reasonSchema,
});
export type ICancelComputedOutboxFieldCommandInput = z.input<
  typeof cancelComputedOutboxFieldInputSchema
>;

export class CancelComputedOutboxFieldCommand extends PublicCommand {
  private constructor(
    readonly targetId: string,
    readonly fieldId: string,
    readonly reason: string | undefined
  ) {
    super();
  }

  static create(raw: unknown): Result<CancelComputedOutboxFieldCommand, DomainError> {
    const parsed = cancelComputedOutboxFieldInputSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        domainError.validation({ message: 'Invalid CancelComputedOutboxFieldCommand input' })
      );
    }
    return ok(
      new CancelComputedOutboxFieldCommand(
        parsed.data.targetId,
        parsed.data.fieldId,
        parsed.data.reason
      )
    );
  }
}

export const resumeComputedOutboxFieldInputSchema = z.object({
  targetId: targetIdSchema,
  leaseId: targetIdSchema,
});
export type IResumeComputedOutboxFieldCommandInput = z.input<
  typeof resumeComputedOutboxFieldInputSchema
>;

export class ResumeComputedOutboxFieldCommand extends PublicCommand {
  private constructor(
    readonly targetId: string,
    readonly leaseId: string
  ) {
    super();
  }

  static create(raw: unknown): Result<ResumeComputedOutboxFieldCommand, DomainError> {
    const parsed = resumeComputedOutboxFieldInputSchema.safeParse(raw);
    if (!parsed.success) {
      return err(
        domainError.validation({ message: 'Invalid ResumeComputedOutboxFieldCommand input' })
      );
    }
    return ok(new ResumeComputedOutboxFieldCommand(parsed.data.targetId, parsed.data.leaseId));
  }
}
