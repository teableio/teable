import { resolve } from 'node:path';
import type { Readable as ReadableStream } from 'node:stream';
import { HttpErrorCode } from '@teable/core';
import { UploadType } from '@teable/openapi';
import { storageConfig } from '../../../configs/storage';
import { CustomHttpException } from '../../../custom.exception';
import type {
  IListObjectsOptions,
  IListObjectsResult,
  IObjectMeta,
  IPresignParams,
  IPresignRes,
} from './types';

/** The stored object is not the size its upload signature was issued for. */
export class UploadSizeMismatchException extends CustomHttpException {
  constructor() {
    super('Size mismatch', HttpErrorCode.VALIDATION_ERROR, {
      localization: {
        i18nKey: 'httpErrors.attachment.sizeMismatch',
      },
    });
  }
}

export default abstract class StorageAdapter {
  /**
   * Not every storage holds an upload to the size its signature declared (a MinIO presigned url
   * does not sign Content-Length), so the size is checked again once the object is stored.
   */
  static assertDeclaredSize(size: number, declaredSize?: number) {
    if (typeof declaredSize === 'number' && declaredSize !== size) {
      throw new UploadSizeMismatchException();
    }
  }

  static readonly TEMPORARY_DIR = resolve(process.cwd(), '.temporary');

  static readonly getBucket = (type: UploadType) => {
    switch (type) {
      case UploadType.Table:
      case UploadType.Import:
      case UploadType.ExportBase:
      case UploadType.Comment:
      case UploadType.App:
      case UploadType.ChatFile:
      case UploadType.Automation:
      case UploadType.RecordHistory:
      case UploadType.RecordRemoval:
      case UploadType.Artifact:
      case UploadType.ArtifactThumbnail:
      case UploadType.WorkflowRunCold:
      case UploadType.AuditLogCold:
      case UploadType.UserDataExport:
      case UploadType.Feedback:
        return storageConfig().privateBucket;
      case UploadType.Avatar:
      case UploadType.OAuth:
      case UploadType.Form:
      case UploadType.Plugin:
      case UploadType.Logo:
      case UploadType.Template:
      case UploadType.ChatDataVisualizationCode:
      case UploadType.SpaceAvatar:
      case UploadType.Mcp:
        return storageConfig().publicBucket;
      default:
        throw new CustomHttpException('Invalid upload type', HttpErrorCode.VALIDATION_ERROR, {
          localization: {
            i18nKey: 'httpErrors.attachment.invalidUploadType',
          },
        });
    }
  };

  static readonly getDir = (type: UploadType): string => {
    switch (type) {
      case UploadType.Table:
        return 'table';
      case UploadType.Avatar:
        return 'avatar';
      case UploadType.Form:
        return 'form';
      case UploadType.OAuth:
        return 'oauth';
      case UploadType.Import:
        return 'import';
      case UploadType.Plugin:
        return 'plugin';
      case UploadType.Comment:
        return 'comment';
      case UploadType.Logo:
        return 'logo';
      case UploadType.ExportBase:
        return 'export-base';
      case UploadType.Template:
        return 'template';
      case UploadType.ChatDataVisualizationCode:
        return 'chat-data-visualization-code';
      case UploadType.App:
        return 'app';
      case UploadType.ChatFile:
        return 'chat-file';
      case UploadType.Automation:
        return 'automation';
      case UploadType.RecordHistory:
        return 'record-history';
      case UploadType.SpaceAvatar:
        return 'space-avatar';
      case UploadType.RecordRemoval:
        return 'record-removal';
      case UploadType.WorkflowRunCold:
        return 'workflow-run';
      case UploadType.AuditLogCold:
        return 'audit-log';
      case UploadType.Artifact:
        return 'artifact';
      case UploadType.ArtifactThumbnail:
        return 'artifact-thumbnail';
      case UploadType.UserDataExport:
        return 'user-data-export';
      case UploadType.Mcp:
        return 'mcp';
      case UploadType.Feedback:
        return 'feedback';
      default:
        throw new CustomHttpException('Invalid upload type', HttpErrorCode.VALIDATION_ERROR, {
          localization: {
            i18nKey: 'httpErrors.attachment.invalidUploadType',
          },
        });
    }
  };

  static readonly isPublicBucket = (bucket: string) => {
    return bucket === storageConfig().publicBucket;
  };

  /**
   * Cache-Control injected into presigned GET urls of private-bucket objects
   * at sign time (covers legacy and new objects alike). private = browser
   * cache only; max-age stays below the presigned url reuse window
   * (urlExpireIn * 0.5), after which the url — and thus the cache key —
   * rotates anyway, and it also bounds how long a revoked user can still see
   * a locally cached copy.
   */
  static readonly PRIVATE_PREVIEW_CACHE_CONTROL = 'private, max-age=86400';

  /**
   * Cache-Control stored as object metadata at upload time. Public-bucket types
   * only: private-bucket objects are served through presigned GET urls whose
   * caching is controlled at sign time, not on the object.
   */
  static readonly getCacheControl = (type: UploadType): string | undefined => {
    switch (type) {
      // presigned uploads keyed by content hash / random token, never overwritten
      case UploadType.Template:
      case UploadType.Form:
      case UploadType.OAuth:
      case UploadType.ChatDataVisualizationCode:
        return 'public, max-age=31536000, immutable';
      // fixed keys overwritten in place. Avatar urls carry a ?v= version
      // query where stored, but table cell values (user/createdBy/
      // lastModifiedBy) rebuild the url without it, and logo/plugin have no
      // busting at all — staleness after an overwrite is bounded by this
      // max-age, so keep it short.
      case UploadType.Avatar:
      case UploadType.SpaceAvatar:
      case UploadType.Mcp:
      case UploadType.Logo:
      case UploadType.Plugin:
        return 'public, max-age=3600';
      default:
        return undefined;
    }
  };

  /**
   * generate presigned url
   * @param bucket bucket name
   * @param dir storage dir
   * @param params presigned params, limit presigned url upload file
   * @returns presigned url and upload params
   */
  abstract presigned(bucket: string, dir: string, params: IPresignParams): Promise<IPresignRes>;

  /**
   * get object meta
   * @param bucket bucket name
   * @param path path name
   * @param token presigned token
   * @param declaredSize size the upload was signed for; an object of another size is refused
   *   with UploadSizeMismatchException before its body is read
   * @returns object meta
   */
  abstract getObjectMeta(
    bucket: string,
    path: string,
    token: string,
    declaredSize?: number
  ): Promise<IObjectMeta>;

  /**
   * The url getObjectMeta answers for an object, made without reading the object
   */
  abstract getObjectUrl(bucket: string, path: string, mimetype: string): string;

  /**
   * get preview url
   * @param bucket bucket name
   * @param path path name
   * @param respHeaders response headers, example: { 'Content-Type': 'images/png' }
   */
  abstract getPreviewUrl(
    bucket: string,
    path: string,
    expiresIn?: number,
    respHeaders?: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      [key: string]: any;
    }
  ): Promise<string>;

  /**
   * uploadFile with file path
   * @param bucket bucket name
   * @param path path name
   * @param filePath file path
   * @param metadata Metadata of the object.
   */
  abstract uploadFileWidthPath(
    bucket: string,
    path: string,
    filePath: string,
    metadata: Record<string, unknown>
  ): Promise<{ hash: string; path: string }>;

  /**
   * uploadFile with file stream
   * @param bucket bucket name
   * @param path path name
   * @param stream file stream
   * @param metadata Metadata of the object.
   */
  abstract uploadFile(
    bucket: string,
    path: string,
    stream: Buffer | ReadableStream,
    metadata?: Record<string, unknown>
  ): Promise<{ hash: string; path: string }>;

  /**
   * Upload a stream, retaining cancellation until transport and multipart cleanup settle.
   * A cancelled signal prevents new upload work, including after the source reaches EOF.
   */
  abstract uploadFileStream(
    bucket: string,
    path: string,
    stream: Buffer | ReadableStream,
    metadata?: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<{ hash: string; path: string }>;

  /**
   * cut image
   * @param bucket bucket name
   * @param path path name
   * @param width width
   * @param height height
   * @param newPath save as new path
   * @returns cut image url
   */
  abstract cropImage(
    bucket: string,
    path: string,
    width?: number,
    height?: number,
    newPath?: string
  ): Promise<string>;

  abstract downloadFile(
    bucket: string,
    path: string,
    signal?: AbortSignal
  ): Promise<ReadableStream>;

  /** Whether an object is stored under exactly this path. */
  abstract fileExists(bucket: string, path: string): Promise<boolean>;

  /**
   * list objects under a prefix (paginated internally; returns the full result)
   * @param bucket bucket name
   * @param prefix key prefix, e.g. `record-history/v1/tblxxx/`
   * @param options delimiter groups keys into `prefixes` like S3 common prefixes
   */
  abstract listObjects(
    bucket: string,
    prefix: string,
    options?: IListObjectsOptions
  ): Promise<IListObjectsResult>;

  abstract deleteDir(bucket: string, path: string, throwError?: boolean): Promise<void>;

  /**
   * delete a single file
   * @param bucket bucket name
   * @param path path name
   */
  abstract deleteFile(bucket: string, path: string): Promise<void>;
}
