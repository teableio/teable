import { Injectable, InternalServerErrorException } from '@nestjs/common';
import { ClsService } from 'nestjs-cls';
import { CacheService } from '../../../cache/cache.service';
import type { IUndoRedoOperation } from '../../../cache/types';
import { IThresholdConfig, ThresholdConfig } from '../../../configs/threshold.config';
import { EventEmitterService } from '../../../event-emitter/event-emitter.service';
import { Events } from '../../../event-emitter/events';
import type { IClsStore } from '../../../types/cls';
import { buildLegacyRedoKey } from '../open-api/undo-redo-engine-preference';

@Injectable()
export class UndoRedoStackService {
  constructor(
    private readonly cls: ClsService<IClsStore>,
    private readonly eventEmitterService: EventEmitterService,
    private readonly cacheService: CacheService,
    @ThresholdConfig() private readonly thresholdConfig: IThresholdConfig
  ) {}

  private async getUndoStack(userId: string, tableId: string, windowId: string) {
    return (await this.cacheService.get(`operations:undo:${userId}:${tableId}:${windowId}`)) || [];
  }

  private async getRedoStack(userId: string, tableId: string, windowId: string) {
    return (await this.cacheService.get(buildLegacyRedoKey(userId, tableId, windowId))) || [];
  }

  private async setUndoStack(
    userId: string,
    tableId: string,
    windowId: string,
    undoStack: IUndoRedoOperation[]
  ) {
    await this.cacheService.set(
      `operations:undo:${userId}:${tableId}:${windowId}`,
      undoStack,
      this.thresholdConfig.undoExpirationTime
    );
  }

  private async setRedoStack(
    userId: string,
    tableId: string,
    windowId: string,
    redoStack: IUndoRedoOperation[]
  ) {
    await this.cacheService.set(
      buildLegacyRedoKey(userId, tableId, windowId),
      redoStack,
      this.thresholdConfig.undoExpirationTime
    );
  }

  /**
   * The entry the next legacy undo would replay, without consuming it. A
   * window can hold legacy and v2 entries at once on a base whose record
   * writes stay on v1 while an endpoint runs on v2; the host compares
   * `createdAt` between the two stacks so replay stays in write order.
   */
  async peekUndo(tableId: string, windowId: string): Promise<IUndoRedoOperation | null> {
    const userId = this.cls.get('user.id');
    const undoStack = await this.getUndoStack(userId, tableId, windowId);
    return undoStack.at(-1) ?? null;
  }

  async peekRedo(tableId: string, windowId: string): Promise<IUndoRedoOperation | null> {
    const userId = this.cls.get('user.id');
    const redoStack = await this.getRedoStack(userId, tableId, windowId);
    return redoStack.at(-1) ?? null;
  }

  async push(
    userId: string,
    tableId: string,
    windowId: string,
    operation: IUndoRedoOperation
  ): Promise<void> {
    const maxUndoStackSize = this.thresholdConfig.maxUndoStackSize;
    let undoStack = await this.getUndoStack(userId, tableId, windowId);

    // Stamp new entries so the host can order this stack against the v2 stack.
    // Entries replayed between stacks keep the timestamp they were pushed with.
    const entry = operation.createdAt
      ? operation
      : ({ ...operation, createdAt: new Date().toISOString() } as IUndoRedoOperation);
    undoStack.push(entry);
    if (undoStack.length > this.thresholdConfig.maxUndoStackSize) {
      undoStack = undoStack.slice(-maxUndoStackSize);
    }

    await this.setUndoStack(userId, tableId, windowId, undoStack);

    // Clear redo stack when a new operation is pushed
    await this.cacheService.del(buildLegacyRedoKey(userId, tableId, windowId));

    this.eventEmitterService.emit(Events.OPERATION_PUSH, entry);
  }

  async mergeLastOperation(
    userId: string,
    tableId: string,
    windowId: string,
    merge: (operation: IUndoRedoOperation) => IUndoRedoOperation | null
  ): Promise<boolean> {
    const undoStack = await this.getUndoStack(userId, tableId, windowId);
    if (!undoStack.length) {
      return false;
    }

    const lastIndex = undoStack.length - 1;
    const merged = merge(undoStack[lastIndex]);
    if (!merged) {
      return false;
    }

    undoStack[lastIndex] = merged;
    await this.setUndoStack(userId, tableId, windowId, undoStack);
    return true;
  }

  async popUndo(tableId: string, windowId: string) {
    const userId = this.cls.get('user.id');
    const undoStack = await this.getUndoStack(userId, tableId, windowId);
    const redoStack = await this.getRedoStack(userId, tableId, windowId);

    const operation = undoStack.pop();

    return {
      operation,
      push: async (newOperation: IUndoRedoOperation) => {
        if (!newOperation) {
          throw new InternalServerErrorException('No operation to undo');
        }
        redoStack.push(newOperation);
        await this.setUndoStack(userId, tableId, windowId, undoStack);
        await this.setRedoStack(userId, tableId, windowId, redoStack);
      },
    };
  }

  async popRedo(tableId: string, windowId: string) {
    const userId = this.cls.get('user.id');
    const undoStack = await this.getUndoStack(userId, tableId, windowId);
    const redoStack = await this.getRedoStack(userId, tableId, windowId);

    const operation = redoStack.pop();

    return {
      operation,
      push: async (newOperation: IUndoRedoOperation) => {
        if (!newOperation) {
          throw new InternalServerErrorException('No operation to redo');
        }
        undoStack.push(newOperation);
        await this.setUndoStack(userId, tableId, windowId, undoStack);
        await this.setRedoStack(userId, tableId, windowId, redoStack);
      },
    };
  }
}
