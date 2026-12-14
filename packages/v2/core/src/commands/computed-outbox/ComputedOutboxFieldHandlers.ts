import { inject, injectable } from '@teable/v2-di';
import type { Result } from 'neverthrow';

import type { ComputedOutboxPauseScope } from '../../domain/computed/outbox';
import type { DomainError } from '../../domain/shared/DomainError';
import type { IComputedOutboxAdmin } from '../../ports/ComputedOutboxAdmin';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import { v2CoreTokens } from '../../ports/tokens';
import { CommandHandler, type ICommandHandler } from '../CommandHandler';
import {
  CancelComputedOutboxFieldCommand,
  PauseComputedOutboxFieldCommand,
  ResumeComputedOutboxFieldCommand,
} from './ComputedOutboxFieldCommands';

export class PauseComputedOutboxFieldResult {
  private constructor(readonly scope: ComputedOutboxPauseScope) {}
  static create(scope: ComputedOutboxPauseScope): PauseComputedOutboxFieldResult {
    return new PauseComputedOutboxFieldResult(scope);
  }
}

@CommandHandler(PauseComputedOutboxFieldCommand)
@injectable()
export class PauseComputedOutboxFieldHandler implements ICommandHandler<
  PauseComputedOutboxFieldCommand,
  PauseComputedOutboxFieldResult
> {
  constructor(
    @inject(v2CoreTokens.computedOutboxAdmin) private readonly admin: IComputedOutboxAdmin
  ) {}
  async handle(
    context: IExecutionContext,
    command: PauseComputedOutboxFieldCommand
  ): Promise<Result<PauseComputedOutboxFieldResult, DomainError>> {
    const result = await this.admin.pauseField(context, {
      targetId: command.targetId,
      fieldId: command.fieldId,
      reason: command.reason,
      durationMinutes: command.durationMinutes,
      actor: context.actorId.toString(),
    });
    return result.map(PauseComputedOutboxFieldResult.create);
  }
}

export type ComputedOutboxFieldCancellation = {
  lease: ComputedOutboxPauseScope;
  parkedTaskCount: number;
};

export class CancelComputedOutboxFieldResult {
  private constructor(readonly cancellation: ComputedOutboxFieldCancellation) {}
  static create(cancellation: ComputedOutboxFieldCancellation): CancelComputedOutboxFieldResult {
    return new CancelComputedOutboxFieldResult(cancellation);
  }
}

@CommandHandler(CancelComputedOutboxFieldCommand)
@injectable()
export class CancelComputedOutboxFieldHandler implements ICommandHandler<
  CancelComputedOutboxFieldCommand,
  CancelComputedOutboxFieldResult
> {
  constructor(
    @inject(v2CoreTokens.computedOutboxAdmin) private readonly admin: IComputedOutboxAdmin
  ) {}
  async handle(
    context: IExecutionContext,
    command: CancelComputedOutboxFieldCommand
  ): Promise<Result<CancelComputedOutboxFieldResult, DomainError>> {
    const result = await this.admin.cancelField(context, {
      targetId: command.targetId,
      fieldId: command.fieldId,
      reason: command.reason,
      actor: context.actorId.toString(),
    });
    return result.map(CancelComputedOutboxFieldResult.create);
  }
}

export class ResumeComputedOutboxFieldResult {
  private constructor(readonly scope: ComputedOutboxPauseScope | null) {}
  static create(scope: ComputedOutboxPauseScope | null): ResumeComputedOutboxFieldResult {
    return new ResumeComputedOutboxFieldResult(scope);
  }
}

@CommandHandler(ResumeComputedOutboxFieldCommand)
@injectable()
export class ResumeComputedOutboxFieldHandler implements ICommandHandler<
  ResumeComputedOutboxFieldCommand,
  ResumeComputedOutboxFieldResult
> {
  constructor(
    @inject(v2CoreTokens.computedOutboxAdmin) private readonly admin: IComputedOutboxAdmin
  ) {}
  async handle(
    context: IExecutionContext,
    command: ResumeComputedOutboxFieldCommand
  ): Promise<Result<ResumeComputedOutboxFieldResult, DomainError>> {
    const result = await this.admin.resumeField(context, {
      targetId: command.targetId,
      leaseId: command.leaseId,
      actor: context.actorId.toString(),
    });
    return result.map(ResumeComputedOutboxFieldResult.create);
  }
}
