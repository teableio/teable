import { Controller, Headers, Param, Post, Res, UseGuards, UseInterceptors } from '@nestjs/common';
import type { IRedoVo, IUndoRedoStreamEvent, IUndoVo } from '@teable/openapi';
import type { Response } from 'express';
import { ClsService } from 'nestjs-cls';
import { CustomHttpException } from '../../../custom.exception';
import type { IClsStore } from '../../../types/cls';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { UseExplicitV2Attribution } from '../../canary/decorators/native-v2-feature.decorator';
import { UseV2Feature } from '../../canary/decorators/use-v2-feature.decorator';
import { V2FeatureGuard } from '../../canary/guards/v2-feature.guard';
import { V2IndicatorInterceptor } from '../../canary/interceptors/v2-indicator.interceptor';
import { setRequestV2Attribution } from '../../canary/v2-attribution';
import { getErrorLocalization } from '../../v2/v2-http-error';
import {
  UndoRedoService,
  X_TEABLE_UNDO_REDO_ENGINE_HEADER,
  type IUndoRedoEngine,
} from './undo-redo.service';

const undoMode = 'undo';
const redoMode = 'redo';
const tableReadPermission = 'table|read';
const windowIdHeader = 'x-window-id';

@UseExplicitV2Attribution()
@UseGuards(V2FeatureGuard)
@UseInterceptors(V2IndicatorInterceptor)
@Controller('api/table/:tableId/undo-redo')
export class UndoRedoController {
  constructor(
    private readonly undoRedoService: UndoRedoService,
    private readonly cls: ClsService<IClsStore>
  ) {}

  @Permissions(tableReadPermission)
  @Post(undoMode)
  @UseV2Feature('undoRedo')
  async undo(
    @Headers(windowIdHeader) windowId: string,
    @Param('tableId') tableId: string,
    @Res({ passthrough: true }) res: Response,
    @Headers('idempotency-key') actionId?: string
  ): Promise<IUndoVo> {
    this.cls.set('trashActionId', actionId);
    const result = await this.undoRedoService.undo(tableId, windowId);
    if (result.body.status !== 'empty') this.applyUndoRedoEngineAttribution(result.engine, res);
    res.setHeader(X_TEABLE_UNDO_REDO_ENGINE_HEADER, result.engine);
    return result.body;
  }

  @Permissions(tableReadPermission)
  @Post(redoMode)
  @UseV2Feature('undoRedo')
  async redo(
    @Headers(windowIdHeader) windowId: string,
    @Param('tableId') tableId: string,
    @Res({ passthrough: true }) res: Response
  ): Promise<IRedoVo> {
    const result = await this.undoRedoService.redo(tableId, windowId);
    if (result.body.status !== 'empty') this.applyUndoRedoEngineAttribution(result.engine, res);
    res.setHeader(X_TEABLE_UNDO_REDO_ENGINE_HEADER, result.engine);
    return result.body;
  }

  @Permissions(tableReadPermission)
  @Post('undo-stream')
  @UseV2Feature('undoRedo')
  async undoStream(
    @Headers(windowIdHeader) windowId: string,
    @Param('tableId') tableId: string,
    @Res() response: Response,
    @Headers('idempotency-key') actionId?: string
  ): Promise<void> {
    this.cls.set('trashActionId', actionId);
    await this.streamUndoRedoResponse(response, undoMode, () =>
      this.undoRedoService.undoStream(tableId, windowId)
    );
  }

  @Permissions(tableReadPermission)
  @Post('redo-stream')
  @UseV2Feature('undoRedo')
  async redoStream(
    @Headers(windowIdHeader) windowId: string,
    @Param('tableId') tableId: string,
    @Res() response: Response
  ): Promise<void> {
    await this.streamUndoRedoResponse(response, redoMode, () =>
      this.undoRedoService.redoStream(tableId, windowId)
    );
  }

  private applyUndoRedoEngineAttribution(engine: IUndoRedoEngine, response: Response) {
    setRequestV2Attribution(
      this.cls,
      { useV2: engine === 'v2', v2Reason: 'undo_redo_engine', v2Feature: 'undoRedo' },
      response
    );
  }

  // The first replay event identifies the engine before SSE headers are flushed.
  private prepareUndoRedoStreamResponse(response: Response) {
    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();
  }

  private isUndoRedoStreamClosed(response: Response) {
    return response.writableEnded || response.destroyed;
  }

  private sendUndoRedoSseEvent(response: Response, data: IUndoRedoStreamEvent) {
    if (this.isUndoRedoStreamClosed(response)) {
      return;
    }
    response.write(`data: ${JSON.stringify(data)}\n\n`);
    (response as Response & { flush?: () => void }).flush?.();
  }

  private startUndoRedoHeartbeat(response: Response) {
    const heartbeat = setInterval(() => {
      if (this.isUndoRedoStreamClosed(response)) {
        return;
      }
      response.write(': ping\n\n');
      (response as Response & { flush?: () => void }).flush?.();
    }, 15_000);

    const onClose = () => clearInterval(heartbeat);
    response.on('close', onClose);
    return () => {
      clearInterval(heartbeat);
      response.off?.('close', onClose);
    };
  }

  private resolveStreamEngine(event: IUndoRedoStreamEvent): IUndoRedoEngine | undefined {
    if (event.id === 'done' && event.status === 'empty') {
      return undefined;
    }
    return event.engine === 'v2' ? 'v2' : undefined;
  }

  private async streamUndoRedoResponse(
    response: Response,
    mode: typeof undoMode | typeof redoMode,
    createStream: () => AsyncIterable<IUndoRedoStreamEvent>
  ) {
    let prepared = false;
    let stopHeartbeat: (() => void) | undefined;
    const prepare = (engine?: IUndoRedoEngine) => {
      if (prepared || this.isUndoRedoStreamClosed(response)) {
        return;
      }
      if (engine) {
        this.applyUndoRedoEngineAttribution(engine, response);
        response.setHeader(X_TEABLE_UNDO_REDO_ENGINE_HEADER, engine);
      }
      this.prepareUndoRedoStreamResponse(response);
      stopHeartbeat = this.startUndoRedoHeartbeat(response);
      prepared = true;
    };

    try {
      for await (const event of createStream()) {
        if (this.isUndoRedoStreamClosed(response)) {
          break;
        }
        prepare(this.resolveStreamEngine(event));
        this.sendUndoRedoSseEvent(response, event);
      }
    } catch (error) {
      prepare();
      const localization = getErrorLocalization(error);
      this.sendUndoRedoSseEvent(response, {
        id: 'error',
        mode,
        message: error instanceof Error ? error.message : 'Undo/redo stream failed',
        ...(error instanceof CustomHttpException ? { code: error.code } : {}),
        ...(localization ? { localization } : {}),
      });
    } finally {
      stopHeartbeat?.();
      if (!this.isUndoRedoStreamClosed(response)) {
        response.end();
      }
    }
  }
}
