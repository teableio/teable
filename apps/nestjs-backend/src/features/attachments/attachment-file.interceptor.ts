import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { Injectable, Logger, PayloadTooLargeException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import fse from 'fs-extra';
import multer from 'multer';
import { finalize, type Observable } from 'rxjs';
import { IThresholdConfig, ThresholdConfig } from '../../configs/threshold.config';
import { fileSizeExceeded } from './utils';

// The form carries one file or, instead of it, the url of one.
const MAX_TEXT_FIELDS = 5;

const ReceiveFile = FileInterceptor('file');

/**
 * Receives the `file` of a multipart attachment upload. It goes to a temporary file rather than
 * into memory, where a few large uploads at once would take the process down, and it is cut off
 * at the configured size instead of being measured once all of it has arrived. The temporary file
 * is removed when the request ends.
 */
@Injectable()
export class AttachmentFileInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AttachmentFileInterceptor.name);
  private readonly receiveFile: NestInterceptor;

  constructor(@ThresholdConfig() private readonly thresholdConfig: IThresholdConfig) {
    this.receiveFile = new ReceiveFile({
      storage: multer.diskStorage({}),
      limits: {
        fileSize: thresholdConfig.maxOpenapiAttachmentUploadSize,
        files: 1,
        fields: MAX_TEXT_FIELDS,
      },
    });
  }

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const handled = await this.receive(context, next);
    const path = context.switchToHttp().getRequest<Request>().file?.path;
    return handled.pipe(
      finalize(() => {
        if (!path) return;
        fse.remove(path).catch((error) => this.logger.warn(`Could not remove ${path}: ${error}`));
      })
    );
  }

  private async receive(context: ExecutionContext, next: CallHandler) {
    try {
      return await this.receiveFile.intercept(context, next);
    } catch (error) {
      if (error instanceof PayloadTooLargeException) {
        throw fileSizeExceeded(this.thresholdConfig.maxOpenapiAttachmentUploadSize);
      }
      throw error;
    }
  }
}
