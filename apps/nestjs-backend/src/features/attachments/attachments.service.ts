/* eslint-disable sonarjs/no-duplicate-string */
/* eslint-disable @typescript-eslint/naming-convention */
import type { IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Injectable, Logger } from '@nestjs/common';
import {
  FieldType,
  generateAttachmentId,
  HttpErrorCode,
  isAnonymous,
  ViewType,
  type IAttachmentItem,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import {
  axios,
  UploadType,
  type INotifyVo,
  type SignatureRo,
  type SignatureVo,
} from '@teable/openapi';
// eslint-disable-next-line no-restricted-imports -- Header utilities only; requests use the SSRF-safe shared client.
import { AxiosHeaders, type AxiosResponse, type RawAxiosHeaders } from 'axios';
import type { Request, Response } from 'express';
import fse from 'fs-extra';
import mimeTypes from 'mime-types';
import { nanoid } from 'nanoid';
import { ClsService } from 'nestjs-cls';
import { CacheService } from '../../cache/cache.service';
import type { IAttachmentSignatureCache } from '../../cache/types';
import { StorageConfig, IStorageConfig } from '../../configs/storage';
import { ThresholdConfig, IThresholdConfig } from '../../configs/threshold.config';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';
import { FileUtils, getSafeAxiosAgents } from '../../utils';
import { isNotHiddenField } from '../../utils/is-not-hidden-field';
import { second } from '../../utils/second';
import type { IShareViewInfo } from '../share/share-auth.service';
import { AttachmentsCropQueueProcessor } from './attachments-crop.processor';
import { AttachmentsStorageService } from './attachments-storage.service';
import { BACKEND_ONLY_DIRS, BACKEND_ONLY_UPLOAD_TYPES } from './backend-only';
import { createDeclaredLengthStream } from './declared-length-stream';
import StorageAdapter, { UploadSizeMismatchException } from './plugins/adapter';
import type { LocalStorage } from './plugins/local';
import {
  extractLocalFilePath,
  normalizeObjectPath,
  validateReadPath,
  type ILocalFileRef,
} from './plugins/local.helper';
import { InjectStorageAdapter } from './plugins/storage';
import type { IObjectMeta, IPresignParams, IPresignRes } from './plugins/types';
import { getSafeUploadContentType } from './plugins/utils';
import { fileSizeExceeded, forceAttachmentDisposition, getExtensionPreview } from './utils';

const notifiedAttachmentSelect = {
  token: true,
  size: true,
  mimetype: true,
  width: true,
  height: true,
  path: true,
} as const;

/**
 * Whether a share lets its visitor put a file into a record. The set of fields a
 * share may write is `ShareViewScopeService.getWritableFields`: with
 * `includeHiddenField` every field, otherwise the ones `isNotHiddenField` keeps
 * (which reads kanban/gallery `visible` and grid `hidden`, so the two rules cannot
 * drift). A form offers its writable fields to a submitter; any other view type
 * needs editing on and a signed-in visitor (`canEdit`). A read-only share, or one
 * whose writable fields hold no attachment field, has nothing to upload to.
 */
export const shareCanUploadAttachments = (
  shareInfo: Pick<IShareViewInfo, 'view'>,
  attachmentFieldIds: readonly string[],
  canEdit: boolean
): boolean => {
  const view = shareInfo.view;
  if (!view) return false;
  const includeHidden = Boolean(view.shareMeta?.includeHiddenField);
  const writable = (id: string) => includeHidden || isNotHiddenField(id, view);
  const hasWritableAttachment = attachmentFieldIds.some(writable);
  if (!hasWritableAttachment) return false;
  return view.type === ViewType.Form ? true : canEdit;
};

@Injectable()
export class AttachmentsService {
  private readonly logger = new Logger(AttachmentsService.name);

  constructor(
    private readonly prismaService: PrismaService,
    private readonly cls: ClsService<IClsStore>,
    private readonly cacheService: CacheService,
    private readonly attachmentsStorageService: AttachmentsStorageService,
    private readonly attachmentsCropQueueProcessor: AttachmentsCropQueueProcessor,
    @StorageConfig() readonly storageConfig: IStorageConfig,
    @ThresholdConfig() readonly thresholdConfig: IThresholdConfig,
    @InjectStorageAdapter() readonly storageAdapter: StorageAdapter
  ) {}
  /**
   * Local upload
   */
  async upload(req: Request, token: string) {
    const tokenCache = await this.cacheService.get(`attachment:signature:${token}`);
    const localStorage = this.storageAdapter as LocalStorage;
    if (!tokenCache) {
      throw new CustomHttpException('Invalid token', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.attachment.invalidToken',
        },
      });
    }
    const { path, bucket } = tokenCache;
    // Cap the streamed body at the configured limit regardless of the declared
    // Content-Length, so a signature with contentLength 0 cannot smuggle an
    // oversized file past the check that only runs on the declared value.
    const file = await localStorage.saveTemporaryFile(
      req,
      this.thresholdConfig.maxAttachmentUploadSize
    );
    try {
      const mimetype = await localStorage.validateToken(token, file);
      const hash = await FileUtils.getHash(file.path);
      await localStorage.save(file.path, join(bucket, path));

      await this.cacheService.set(
        `attachment:upload:${token}`,
        { mimetype, hash, size: file.size },
        second(this.storageConfig.tokenExpireIn)
      );
    } catch (error) {
      // validateToken/save can reject after the body is already on disk; drop the
      // orphaned temp file so rejected uploads do not pile up (save() already
      // removes it on the success path).
      localStorage.removeTemporaryFile(file.path);
      throw error;
    }
  }

  /**
   * Authorizes a read of `path` (`bucket/...`, relative to the storage dir)
   * and returns the headers the object must be served with. The decision is
   * made on the bucket, never on whether a token happened to be supplied:
   * public-bucket objects (avatars, logos, form covers) are linked without a
   * token and need a live attachment row; private-bucket objects need a token
   * sealed to exactly this path, and the backend-only prefixes are never
   * served here at all.
   */
  async authorizeLocalRead(path: string, token?: string): Promise<Record<string, string>> {
    const localStorage = this.storageAdapter as LocalStorage;
    validateReadPath(path, localStorage.storageDir);
    const objectPath = normalizeObjectPath(path);
    const { bucket, token: tokenInPath } = localStorage.parsePath(objectPath);
    let respHeaders: Record<string, string>;
    if (StorageAdapter.isPublicBucket(bucket)) {
      const attachment = await this.prismaService
        .txClient()
        .attachments.findUnique({ where: { token: tokenInPath, deletedTime: null } });
      if (!attachment) {
        throw new CustomHttpException('Invalid path', HttpErrorCode.VALIDATION_ERROR, {
          localization: {
            i18nKey: 'httpErrors.attachment.invalidPath',
          },
        });
      }
      respHeaders = { 'Content-Type': getExtensionPreview(attachment.mimetype) };
    } else {
      if (BACKEND_ONLY_DIRS.has(objectPath.split('/')[1] ?? '')) {
        throw new CustomHttpException('Invalid path', HttpErrorCode.VALIDATION_ERROR, {
          localization: {
            i18nKey: 'httpErrors.attachment.invalidPath',
          },
        });
      }
      if (!token) {
        throw new CustomHttpException('Invalid token', HttpErrorCode.VALIDATION_ERROR, {
          localization: {
            i18nKey: 'httpErrors.attachment.invalidToken',
          },
        });
      }
      respHeaders = { ...(localStorage.verifyReadToken(token, objectPath).respHeaders ?? {}) };
    }
    return forceAttachmentDisposition(respHeaders);
  }

  /** Streams an object already authorized through `authorizeLocalRead`. */
  openLocalFile(path: string) {
    const localStorage = this.storageAdapter as LocalStorage;
    validateReadPath(path, localStorage.storageDir);
    return localStorage.read(path);
  }

  async readLocalFile(path: string, token?: string) {
    const headers = await this.authorizeLocalRead(path, token);
    return { headers, fileStream: this.openLocalFile(path) };
  }

  localFileConditionalCaching(path: string, reqHeaders: IncomingHttpHeaders, res: Response) {
    const localStorage = this.storageAdapter as LocalStorage;
    validateReadPath(path, localStorage.storageDir);
    const ifModifiedSince = reqHeaders['if-modified-since'];
    const lastModifiedTimestamp = localStorage.getLastModifiedTime(path);
    if (!lastModifiedTimestamp) {
      throw new CustomHttpException('Could not find attachment', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.attachment.invalidPath',
        },
      });
    }
    // Comparison of accuracy in seconds
    if (
      !ifModifiedSince ||
      Math.floor(new Date(ifModifiedSince).getTime() / 1000) <
        Math.floor(lastModifiedTimestamp / 1000)
    ) {
      res.set('Last-Modified', new Date(lastModifiedTimestamp).toUTCString());
      return false;
    }
    return true;
  }

  /**
   * The share header alone does not let a visitor upload. Only a share that can
   * put a file into a record gets a token, and only for a table attachment: see
   * {@link shareCanUploadAttachments}.
   */
  async assertShareCanUpload(shareInfo: IShareViewInfo, type: UploadType): Promise<void> {
    if (type === UploadType.Table) {
      const attachmentFields = await this.prismaService.txClient().field.findMany({
        where: {
          tableId: shareInfo.tableId,
          type: FieldType.Attachment,
          deletedTime: null,
          OR: [{ isLookup: null }, { isLookup: false }],
        },
        select: { id: true },
      });
      const canEdit = Boolean(this.cls.get('permissions')?.includes('record|update'));
      // A form that requires sign-in to submit must not hand an anonymous visitor
      // an upload token, matching what the submit route itself allows.
      const formNeedsLogin =
        shareInfo.view?.type === ViewType.Form &&
        Boolean(shareInfo.shareMeta?.submit?.requireLogin) &&
        isAnonymous(this.cls.get('user.id'));
      if (
        !formNeedsLogin &&
        shareCanUploadAttachments(
          shareInfo,
          attachmentFields.map(({ id }) => id),
          canEdit
        )
      ) {
        return;
      }
    }
    throw new CustomHttpException(
      'This share does not allow uploading attachments',
      HttpErrorCode.RESTRICTED_RESOURCE,
      { localization: { i18nKey: 'httpErrors.permission.notAllowedOperation' } }
    );
  }

  async signature(signatureRo: SignatureRo & { internal?: boolean }): Promise<SignatureVo> {
    const { type, ...presignedParams } = signatureRo;
    // cold archive parts are written exclusively by the backend flushers
    // (never presigned); a client-signed upload under these prefixes could
    // forge or corrupt cold parts and _stats.json
    if (BACKEND_ONLY_UPLOAD_TYPES.has(type)) {
      throw new CustomHttpException(
        'this upload type cannot be signed',
        HttpErrorCode.VALIDATION_ERROR
      );
    }
    const contentLength = signatureRo.contentLength;
    const MAX_FILE_SIZE = this.thresholdConfig.maxAttachmentUploadSize;
    if (contentLength > MAX_FILE_SIZE) {
      this.throwFileSizeExceeded(MAX_FILE_SIZE);
    }
    const dir = StorageAdapter.getDir(type);
    const bucket = StorageAdapter.getBucket(type);
    const res = await this.storageAdapter.presigned(bucket, dir, {
      ...presignedParams,
      cacheControl: StorageAdapter.getCacheControl(type),
    });
    const { path, token } = res;
    await this.cacheService.set(
      `attachment:signature:${token}`,
      { path, bucket, contentLength },
      signatureRo.expiresIn ?? second(this.storageConfig.tokenExpireIn)
    );
    return res;
  }

  async presignedInternal(
    bucket: string,
    path: string,
    filename: string,
    params: Omit<IPresignParams, 'internal' | 'hash'>
  ): Promise<IPresignRes> {
    const resPresigned = await this.storageAdapter.presigned(bucket, path, {
      ...params,
      hash: filename,
    });
    if (this.storageConfig.provider === 'local') {
      await this.cacheService.set(
        `attachment:signature:${resPresigned.token}`,
        { path: resPresigned.path, bucket, hash: filename },
        params.expiresIn ?? second(this.storageConfig.tokenExpireIn)
      );
    }
    return resPresigned;
  }

  async notify(token: string, filename?: string): Promise<INotifyVo> {
    const tokenCache = await this.cacheService.get(`attachment:signature:${token}`);
    if (!tokenCache) {
      throw new CustomHttpException('Invalid token', HttpErrorCode.VALIDATION_ERROR, {
        localization: {
          i18nKey: 'httpErrors.attachment.invalidToken',
        },
      });
    }
    const { path, bucket } = tokenCache;
    // A retried notify answers with the stored attachment without reading the object again.
    const stored = await this.prismaService
      .txClient()
      .attachments.findUnique({ where: { token }, select: notifiedAttachmentSelect });
    const { attachment, url } = stored
      ? { attachment: stored, url: this.storageAdapter.getObjectUrl(bucket, path, stored.mimetype) }
      : await this.createUploadedAttachment(token, tokenCache);
    // The job skips an attachment that already has thumbnails, so a retry also makes up for a
    // first notify that stored the attachment but failed to queue it.
    await this.attachmentsCropQueueProcessor.queue.add('attachment_crop_image', {
      token: attachment.token,
      path: attachment.path,
      mimetype: attachment.mimetype,
      height: attachment.height,
      bucket,
    });
    const filenameHeader = filename
      ? {
          // eslint-disable-next-line @typescript-eslint/naming-convention
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        }
      : {};
    return {
      ...attachment,
      size: Number(attachment.size),
      width: attachment.width ?? undefined,
      height: attachment.height ?? undefined,
      url,
      presignedUrl: await this.attachmentsStorageService.getPreviewUrlByPath(
        bucket,
        path,
        token,
        undefined,
        // eslint-disable-next-line @typescript-eslint/naming-convention
        { 'Content-Type': attachment.mimetype, ...filenameHeader }
      ),
    };
  }

  /**
   * Two notifies of one upload can both find no attachment; the insert of the later one is
   * skipped and it answers with the row the other one stored.
   */
  private async createUploadedAttachment(token: string, tokenCache: IAttachmentSignatureCache) {
    const userId = this.cls.get('user.id');
    const { path } = tokenCache;
    const { hash, size, mimetype, width, height, url } = await this.getUploadedObjectMeta(
      token,
      tokenCache
    );
    const inserted = await this.prismaService.txClient().attachments.createManyAndReturn({
      data: [
        {
          hash,
          size,
          mimetype,
          token,
          path,
          width,
          height,
          createdBy: userId,
        },
      ],
      skipDuplicates: true,
      select: notifiedAttachmentSelect,
    });
    const attachment =
      inserted[0] ??
      (await this.prismaService.txClient().attachments.findUniqueOrThrow({
        where: { token },
        select: notifiedAttachmentSelect,
      }));
    return { attachment, url };
  }

  /**
   * The signature capped this upload at the size it declared. Where the storage does not enforce
   * that on the upload itself, the object is refused here instead: it never becomes an attachment,
   * and it is removed so that it does not stay behind in the bucket.
   */
  private async getUploadedObjectMeta(
    token: string,
    { bucket, path, contentLength }: { bucket: string; path: string; contentLength?: number }
  ): Promise<IObjectMeta> {
    try {
      return await this.storageAdapter.getObjectMeta(bucket, path, token, contentLength);
    } catch (error) {
      if (error instanceof UploadSizeMismatchException) {
        this.logger.warn(
          `Upload ${bucket}/${path} is not the ${contentLength} bytes it was signed for, removing it`
        );
        await this.storageAdapter.deleteFile(bucket, path).catch((deleteError) => {
          this.logger.error(`Failed to remove ${bucket}/${path}: ${deleteError?.message}`);
        });
        await this.cacheService.del(`attachment:signature:${token}`);
      }
      throw error;
    }
  }

  private async notifyToAttachmentItem(token: string, filename: string): Promise<IAttachmentItem> {
    const notifyVo = await this.notify(token, filename);
    return {
      ...notifyVo,
      id: generateAttachmentId(),
      name: filename,
    };
  }

  async uploadFile(file: Express.Multer.File): Promise<IAttachmentItem> {
    const MAX_FILE_SIZE = this.thresholdConfig.maxOpenapiAttachmentUploadSize;
    if (file.size > MAX_FILE_SIZE) {
      this.throwFileSizeExceeded(MAX_FILE_SIZE);
    }

    const contentType =
      file.mimetype === 'application/octet-stream'
        ? mimeTypes.lookup(file.originalname) || file.mimetype
        : file.mimetype;
    const contentLength = file.size;

    const { token, url } = await this.signature({
      type: UploadType.Table,
      contentLength,
      contentType,
      internal: true,
    });
    // On disk when it came through a multipart request, in memory when the server made it.
    const fileStream = file.path ? fse.createReadStream(file.path) : Readable.from(file.buffer);
    const filename = Buffer.from(file.originalname, 'latin1').toString('utf-8');
    this.logger.log(
      `Uploading file: ${filename}, size: ${contentLength} bytes, mimetype: ${contentType}`
    );

    await this.uploadStreamToStorage(url, fileStream, contentType, contentLength);

    return await this.notifyToAttachmentItem(token, filename);
  }

  /**
   * Streams an already-open file stream of a known size straight into
   * storage — no temp file, works the same for local, S3 and MinIO backends.
   */
  async uploadFromStream(
    stream: Readable,
    params: { filename: string; contentType: string; contentLength: number },
    uploadType: UploadType = UploadType.Table,
    options?: { signal?: AbortSignal }
  ): Promise<IAttachmentItem> {
    const MAX_FILE_SIZE = this.thresholdConfig.maxOpenapiAttachmentUploadSize;
    const { filename, contentType, contentLength } = params;
    if (contentLength > MAX_FILE_SIZE) {
      this.throwFileSizeExceeded(MAX_FILE_SIZE);
    }

    const { token, url } = await this.signature({
      type: uploadType,
      contentLength,
      contentType,
      internal: true,
    });
    await this.uploadStreamToStorage(url, stream, contentType, contentLength, options?.signal);
    return await this.notifyToAttachmentItem(token, filename);
  }

  async uploadFromUrl(
    fileUrl: string,
    uploadType: UploadType = UploadType.Table
  ): Promise<IAttachmentItem> {
    const MAX_FILE_SIZE = this.thresholdConfig.maxOpenapiAttachmentUploadSize;

    const { contentLength, contentType, tempFilePath } = await this.getFileInfo(
      fileUrl,
      MAX_FILE_SIZE
    );

    // The downloaded file goes whatever fails from here, the size check and signing included.
    try {
      if (contentLength > MAX_FILE_SIZE) {
        this.throwFileSizeExceeded(MAX_FILE_SIZE);
      }

      const filename = this.getFilenameFromUrl(fileUrl);
      const { token, url } = await this.signature({
        type: uploadType,
        contentLength,
        contentType,
        internal: true,
      });
      return await this.uploadUrlContent(
        { url, token, filename },
        { tempFilePath, contentType, contentLength, fileUrl }
      );
    } finally {
      if (tempFilePath) {
        await fse.remove(tempFilePath);
      }
    }
  }

  private async uploadUrlContent(
    signed: { url: string; token: string; filename: string },
    source: {
      tempFilePath: string | null;
      contentType: string;
      contentLength: number;
      fileUrl: string;
    }
  ): Promise<IAttachmentItem> {
    try {
      await this.uploadFileContent(
        signed.url,
        source.tempFilePath,
        source.contentType,
        source.contentLength,
        source.fileUrl
      );
      return await this.notifyToAttachmentItem(signed.token, signed.filename);
    } catch (error) {
      console.error('uploadFromUrl:upload', error);
      throw this.createUrlRejectException();
    }
  }

  private throwFileSizeExceeded(maxFileSize: number): never {
    throw fileSizeExceeded(maxFileSize);
  }

  private createUrlRejectException(): CustomHttpException {
    return new CustomHttpException('Url reject', HttpErrorCode.VALIDATION_ERROR, {
      localization: {
        i18nKey: 'httpErrors.attachment.urlReject',
      },
    });
  }

  private extractLocalFilePath(fileUrl: string): ILocalFileRef | null {
    const localStorage = this.storageAdapter as LocalStorage;
    return extractLocalFilePath(fileUrl, this.storageConfig.provider, localStorage.storageDir);
  }

  /**
   * Read a local file into a temp path, validating size up-front via stat.
   */
  private async getLocalFileInfo(
    relativePath: string,
    maxFileSize: number,
    knownContentType?: string
  ): Promise<{ contentLength: number; contentType: string; tempFilePath: string }> {
    const localStorage = this.storageAdapter as LocalStorage;
    const resolvedPath = resolve(localStorage.storageDir, relativePath);

    // Fast size check before streaming — avoids unnecessary I/O for oversized files
    const stat = await fse.stat(resolvedPath);
    if (stat.size > maxFileSize) {
      this.throwFileSizeExceeded(maxFileSize);
    }

    const tempFilePath = join(tmpdir(), `temp-${nanoid()}`);
    await pipeline(localStorage.read(relativePath), fse.createWriteStream(tempFilePath));

    return {
      contentLength: stat.size,
      // storage paths carry no extension; the type the read url was issued
      // with is the one recorded at upload
      contentType: knownContentType || mimeTypes.lookup(relativePath) || 'application/octet-stream',
      tempFilePath,
    };
  }

  private async getFileInfo(
    fileUrl: string,
    maxFileSize: number
  ): Promise<{ contentLength: number; contentType: string; tempFilePath: string | null }> {
    // Local provider: read directly from filesystem, bypass HTTP entirely. The
    // shortcut skips the read route, so it must apply the route's own
    // authorization — the url's token is the caller's proof for that object,
    // whatever their permissions on the record being written.
    const localFile = this.extractLocalFilePath(fileUrl);
    if (localFile) {
      const headers = await this.authorizeLocalRead(localFile.path, localFile.token).catch(() => {
        throw this.createUrlRejectException();
      });
      return this.getLocalFileInfo(localFile.path, maxFileSize, headers['Content-Type']);
    }

    let contentLength: number | undefined;
    let contentType: string | undefined;
    let tempFilePath: string | null = null;

    try {
      // decompress: false keeps Content-Encoding on the response, which axios drops from a HEAD.
      const headResponse = await axios.head(fileUrl, {
        ...getSafeAxiosAgents(),
        decompress: false,
      });
      const headers = AxiosHeaders.from(headResponse.headers as RawAxiosHeaders);
      // An encoded response declares the length of its encoded body, while the body is decoded
      // as it is read. The size of the file itself is only known once it has been downloaded.
      const encoding = headers.get('content-encoding')?.toString().trim().toLowerCase();
      const isEncoded = Boolean(encoding) && encoding !== 'identity';
      contentLength = isEncoded ? undefined : Number(headers.getContentLength()) || undefined;
      contentType =
        mimeTypes.lookup(fileUrl) ||
        headers.getContentType()?.toString() ||
        'application/octet-stream';
      this.logger.log(
        `HEAD request successful. Content-Length: ${contentLength}, Content-Type: ${contentType}`
      );
    } catch (error) {
      this.logger.warn('HEAD request failed, falling back to GET:', error);
    }

    if (!contentLength) {
      this.logger.log('Content length not available from HEAD request. Downloading file...');
      tempFilePath = join(tmpdir(), `temp-${nanoid()}`);

      const { contentType: contentTypeFromDownLoad } = await this.downloadFile(
        fileUrl,
        tempFilePath,
        maxFileSize
      );
      const stat = await fse.stat(tempFilePath);
      contentLength = stat.size;
      this.logger.log(`File downloaded. Size: ${contentLength} bytes`);

      if (!contentType) {
        contentType =
          mimeTypes.lookup(fileUrl) || contentTypeFromDownLoad || 'application/octet-stream';
      }
    }

    return {
      contentLength,
      contentType: contentType as string,
      tempFilePath,
    };
  }

  private async uploadFileContent(
    url: string,
    tempFilePath: string | null,
    contentType: string,
    contentLength: number,
    fileUrl: string
  ): Promise<void> {
    if (tempFilePath) {
      await this.uploadStreamToStorage(
        url,
        fse.createReadStream(tempFilePath),
        contentType,
        contentLength
      );
      this.logger.log('Upload from temporary file completed');
    } else {
      this.logger.log(`Downloading and uploading from URL: ${fileUrl}`);
      const response = await axios.get(fileUrl, {
        responseType: 'stream',
        ...getSafeAxiosAgents(),
      });
      await this.uploadStreamToStorage(url, response.data, contentType, contentLength);
    }
  }

  // Sends only Content-Type/Length rather than echoing presigned
  // requestHeaders: fine for the private-bucket types every caller uses
  // today, but a public-bucket type would silently lose its Cache-Control
  // metadata here.
  private async uploadStreamToStorage(
    url: string,
    stream: Readable,
    contentType: string,
    contentLength: number,
    signal?: AbortSignal
  ): Promise<void> {
    // The header below does not bound what gets written: the body is held to it here.
    const body = createDeclaredLengthStream(contentLength);
    const bodyFailed = new AbortController();
    // Also ends the request when the source fails before the request starts to read the body.
    pipeline(stream, body).catch((error) => bodyFailed.abort(error));
    try {
      await axios.put(url, body, {
        headers: {
          'Content-Type': getSafeUploadContentType(contentType),
          'Content-Length': contentLength,
        },
        signal: signal ? AbortSignal.any([signal, bodyFailed.signal]) : bodyFailed.signal,
      });
    } catch (error) {
      // What stopped the body (a source error, a length other than the declared one) is the
      // cause, rather than the request it took down with it.
      const cause = body.errored ?? error;
      stream.destroy();
      body.destroy();
      throw cause;
    }
  }

  private getFilenameFromUrl(url: string): string {
    const urlParts = new URL(url);
    const pathParts = urlParts.pathname.split('/');
    const rawFilename = pathParts[pathParts.length - 1] || 'downloaded_file';
    try {
      return decodeURIComponent(rawFilename);
    } catch {
      return rawFilename;
    }
  }

  private async downloadFile(
    url: string,
    filePath: string,
    maxSize: number
  ): Promise<{
    contentType: string | undefined;
  }> {
    let response: AxiosResponse;
    try {
      response = await axios({
        method: 'get',
        url: url,
        responseType: 'stream',
        ...getSafeAxiosAgents(),
      });
    } catch (error) {
      // A user-supplied URL that the remote peer refuses or cannot serve is a
      // rejected input, not a server failure. The axios interceptor in
      // @teable/openapi would otherwise surface HttpError with the default
      // internal error code, turning the remote answer into a bare 500.
      this.logger.warn('Download from URL failed:', error);
      throw this.createUrlRejectException();
    }
    const contentType = AxiosHeaders.from(response.headers as RawAxiosHeaders)
      .getContentType()
      ?.toString();

    let downloadedBytes = 0;
    const sizeLimit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        downloadedBytes += chunk.length;
        if (downloadedBytes > maxSize) {
          callback(fileSizeExceeded(maxSize));
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(response.data, sizeLimit, fse.createWriteStream(filePath));
    } catch (error) {
      // pipeline settles once the file stream has closed, after an open it started has created
      // the file, so the file can be removed for good here.
      await fse.remove(filePath);
      throw error;
    }
    return { contentType };
  }
}
