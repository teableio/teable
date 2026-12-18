/* eslint-disable @typescript-eslint/naming-convention */
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { ANONYMOUS_USER_ID, FieldType, ViewType } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { axios, UploadType, type INotifyVo, type SignatureVo } from '@teable/openapi';
import { AxiosHeaders, type AxiosResponse } from 'axios';
import fse from 'fs-extra';
import { ClsService } from 'nestjs-cls';
import { vi } from 'vitest';
import { getError } from '../../../test/utils/get-error';
import { storageConfig } from '../../configs/storage';
import { GlobalModule } from '../../global/global.module';
import { AttachmentsModule } from './attachments.module';
import { AttachmentsService, shareCanUploadAttachments } from './attachments.service';
import { UploadSizeMismatchException } from './plugins/adapter';
import type { LocalStorage } from './plugins/local';

describe('AttachmentsService', () => {
  let service: AttachmentsService;
  let module: TestingModule;

  beforeEach(async () => {
    module = await Test.createTestingModule({
      imports: [AttachmentsModule, GlobalModule],
    })
      .useMocker((token) => {
        if (token === ClsService || token === PrismaService) {
          return vi.fn();
        }
      })
      .compile();

    service = module.get<AttachmentsService>(AttachmentsService);
  });

  afterEach(async () => {
    await module.close();
    vi.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('parses normalized Axios response headers', async () => {
    const headers = new AxiosHeaders();
    headers.set('content-length', '42');
    headers.set('content-type', 'image/png');
    vi.spyOn(axios, 'head').mockResolvedValue({
      headers,
    } as AxiosResponse);

    const result = await (
      service as unknown as {
        getFileInfo: (
          fileUrl: string,
          maxFileSize: number
        ) => Promise<{ contentLength: number; contentType: string; tempFilePath: string | null }>;
      }
    ).getFileInfo('https://example.com/image', 100);

    expect(result).toEqual({
      contentLength: 42,
      contentType: 'image/png',
      tempFilePath: null,
    });
  });

  describe('upload to storage', () => {
    // Frames requests by Content-Length alone, as a storage does, and keeps every byte it is sent.
    const startStorage = async () => {
      const requests: { requestLine: string; body: string }[] = [];
      const sockets = new Set<Socket>();
      let received = '';
      const server = createServer((socket) => {
        let buffer = Buffer.alloc(0);
        sockets.add(socket);
        socket.on('error', () => undefined);
        socket.on('data', (chunk) => {
          received += chunk.toString('latin1');
          buffer = Buffer.concat([buffer, chunk]);
          for (;;) {
            const headEnd = buffer.indexOf('\r\n\r\n');
            if (headEnd < 0) return;
            const [requestLine, ...headerLines] = buffer
              .subarray(0, headEnd)
              .toString('latin1')
              .split('\r\n');
            const lengthLine = headerLines.find((line) => /^content-length:/i.test(line));
            const bodyEnd = headEnd + 4 + Number(lengthLine?.split(':')[1] ?? 0);
            if (buffer.length < bodyEnd) return;
            requests.push({
              requestLine,
              body: buffer.subarray(headEnd + 4, bodyEnd).toString('latin1'),
            });
            buffer = buffer.subarray(bodyEnd);
            socket.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
          }
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      return {
        requests,
        received: () => received,
        url: (name: string) => `http://127.0.0.1:${port}/private/table/${name}`,
        close: () => {
          sockets.forEach((socket) => socket.destroy());
          server.close();
        },
      };
    };

    // The source of a url import. What it declares in a HEAD is not always what it sends.
    const startOrigin = async () => {
      const gzipped = gzipSync('a'.repeat(4000));
      // Small on the wire, it decodes into many chunks: 2 MB of file.
      const bigGzipped = gzipSync('a'.repeat(2 * 1024 * 1024));
      const server = createHttpServer((req, res) => {
        const isHead = req.method === 'HEAD';
        if (req.url === '/big-gzip.txt') {
          res.writeHead(200, {
            'Content-Type': 'text/plain',
            'Content-Encoding': 'gzip',
            'Content-Length': bigGzipped.length,
          });
          res.end(isHead ? undefined : bigGzipped);
        } else if (req.url === '/head-small.txt') {
          res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': isHead ? 10 : 20 });
          res.end(isHead ? undefined : '0123456789abcdefghij');
        } else if (req.url === '/gzip.txt') {
          res.writeHead(200, {
            'Content-Type': 'text/plain',
            'Content-Encoding': 'gzip',
            'Content-Length': gzipped.length,
          });
          res.end(isHead ? undefined : gzipped);
        } else {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end(isHead ? undefined : 'a'.repeat(4000));
        }
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      return {
        url: (path: string) => `http://127.0.0.1:${port}${path}`,
        close: () => {
          server.closeAllConnections();
          server.close();
        },
      };
    };

    let storage: Awaited<ReturnType<typeof startStorage>>;
    let origin: Awaited<ReturnType<typeof startOrigin>>;

    const upload = (name: string, chunks: string[], contentLength: number) => {
      vi.spyOn(service, 'signature').mockResolvedValueOnce({
        token: name,
        url: storage.url(name),
      } as SignatureVo);
      return service.uploadFromStream(Readable.from(chunks.map((chunk) => Buffer.from(chunk))), {
        filename: `${name}.txt`,
        contentType: 'text/plain',
        contentLength,
      });
    };

    beforeEach(async () => {
      // The origin of these tests is on the loopback address.
      vi.stubEnv('TEABLE_SSRF_PROTECTION_DISABLED', 'true');
      storage = await startStorage();
      origin = await startOrigin();
      vi.spyOn(service, 'notify').mockImplementation(
        async (token) => ({ token, size: 0, mimetype: 'text/plain' }) as INotifyVo
      );
    });

    afterEach(() => {
      storage.close();
      origin.close();
      vi.unstubAllEnvs();
    });

    it('uploads a body of the declared length', async () => {
      const item = await upload('exact', ['0123', '456789'], 10);

      expect(item).toMatchObject({ token: 'exact', name: 'exact.txt' });
      expect(storage.requests).toEqual([
        { requestLine: expect.stringMatching(/^PUT \/private\/table\/exact /), body: '0123456789' },
      ]);
    });

    it('keeps a body that runs over off the connection the next upload is sent on', async () => {
      const error = await getError(() => upload('over', ['0123456789', 'abcdefghij'], 10));
      const next = await upload('next', ['a normal file'], 13);

      expect(error).toBeInstanceOf(UploadSizeMismatchException);
      expect(next).toMatchObject({ token: 'next' });
      // Neither a shorter object nor the bytes past it reached the storage.
      expect(storage.requests).toEqual([
        {
          requestLine: expect.stringMatching(/^PUT \/private\/table\/next /),
          body: 'a normal file',
        },
      ]);
      expect(storage.received()).not.toContain('abcdefghij');
    });

    it('fails a body that stops short instead of leaving the request open', async () => {
      const error = await getError(() => upload('short', ['01234'], 10));

      expect(error).toBeInstanceOf(UploadSizeMismatchException);
      expect(storage.requests).toEqual([]);
    });

    it('fails with the error of a source that broke before the upload began', async () => {
      const source = new Readable({ read: () => undefined });
      source.on('error', () => undefined);
      source.destroy(new Error('source down'));
      vi.spyOn(service, 'signature').mockResolvedValueOnce({
        token: 'broken',
        url: storage.url('broken'),
      } as SignatureVo);

      await expect(
        service.uploadFromStream(source, {
          filename: 'broken.txt',
          contentType: 'text/plain',
          contentLength: 10,
        })
      ).rejects.toThrow('source down');
      expect(storage.requests).toEqual([]);
    });

    it('rejects a url whose body is longer than its HEAD declared', async () => {
      vi.spyOn(service, 'signature').mockResolvedValueOnce({
        token: 'url',
        url: storage.url('url'),
      } as SignatureVo);

      const error = await getError(() => service.uploadFromUrl(origin.url('/head-small.txt')));
      const next = await upload('next', ['a normal file'], 13);

      expect(error).toMatchObject({ message: 'Url reject' });
      expect(next).toMatchObject({ token: 'next' });
      expect(storage.requests).toEqual([
        {
          requestLine: expect.stringMatching(/^PUT \/private\/table\/next /),
          body: 'a normal file',
        },
      ]);
      expect(storage.received()).not.toContain('abcdefghij');
    });

    it('stores the whole decoded file of a url served with a Content-Encoding', async () => {
      vi.spyOn(service, 'signature').mockResolvedValueOnce({
        token: 'gzip',
        url: storage.url('gzip'),
      } as SignatureVo);

      const item = await service.uploadFromUrl(origin.url('/gzip.txt'));

      expect(item).toMatchObject({ token: 'gzip', name: 'gzip.txt' });
      // Its HEAD declares the 40 or so bytes of the encoded body.
      expect(storage.requests).toEqual([
        {
          requestLine: expect.stringMatching(/^PUT \/private\/table\/gzip /),
          body: 'a'.repeat(4000),
        },
      ]);
    });

    it('removes the downloaded file when signing its upload fails', async () => {
      const internals = service as unknown as {
        getFileInfo: (
          fileUrl: string,
          maxFileSize: number
        ) => Promise<{ tempFilePath: string | null }>;
      };
      const getFileInfo = vi.spyOn(internals, 'getFileInfo');
      vi.spyOn(service, 'signature').mockRejectedValueOnce(new Error('cache down'));

      await expect(service.uploadFromUrl(origin.url('/gzip.txt'))).rejects.toThrow('cache down');

      // An encoded url is downloaded to a temp file before it is signed.
      const { tempFilePath } = await getFileInfo.mock.results[0].value;
      expect(tempFilePath).toEqual(expect.any(String));
      expect(await fse.pathExists(tempFilePath as string)).toBe(false);
    });

    describe('download past the size limit', () => {
      const download = (path: string, filePath: string, maxSize: number) =>
        (
          service as unknown as {
            downloadFile: (url: string, filePath: string, maxSize: number) => Promise<unknown>;
          }
        ).downloadFile(origin.url(path), filePath, maxSize);
      const tempPath = (index: number) =>
        join(tmpdir(), `attachments-service-spec-${process.pid}-${Date.now()}-${index}`);

      it('leaves no file behind, even when it fails before the file is open', async () => {
        // The first chunk is over the limit, often before the file has been opened.
        const filePaths = Array.from({ length: 20 }, (_, index) => tempPath(index));

        const errors = await Promise.all(
          filePaths.map((filePath) => getError(() => download('/unsized.txt', filePath, 100)))
        );

        for (const error of errors) {
          expect(error).toMatchObject({ message: expect.stringContaining('File size exceeds') });
        }
        const left = await Promise.all(filePaths.map((filePath) => fse.pathExists(filePath)));
        expect(left).not.toContain(true);
      });

      it('fails a decoded body that runs past the limit while its writes are in flight', async () => {
        const filePath = tempPath(0);

        const error = await getError(() => download('/big-gzip.txt', filePath, 100 * 1024));

        expect(error).toMatchObject({ message: expect.stringContaining('File size exceeds') });
        expect(await fse.pathExists(filePath)).toBe(false);
      });
    });
  });

  describe('readLocalFile', () => {
    const findUnique = vi.fn();
    let localStorage: LocalStorage;
    let privateBucket: string;
    let publicBucket: string;

    const mintToken = (path: string, respHeaders?: Record<string, string>) =>
      localStorage.readTokenCodec.encode({ path, expiresDate: -1, respHeaders });

    beforeEach(() => {
      ({ privateBucket, publicBucket } = storageConfig());
      localStorage = service.storageAdapter as LocalStorage;
      findUnique.mockReset();
      Object.assign(service['prismaService'], {
        txClient: () => ({ attachments: { findUnique } }),
      });
      vi.spyOn(localStorage, 'read').mockImplementation(
        () => Readable.from([]) as ReturnType<LocalStorage['read']>
      );
    });

    it('rejects a private object without a token before touching storage', async () => {
      const error = await getError(() => service.readLocalFile(`${privateBucket}/table/a`));

      expect(error?.message).toBe('Invalid token');
      expect(error?.status).toBe(400);
      expect(findUnique).not.toHaveBeenCalled();
      expect(localStorage.read).not.toHaveBeenCalled();
    });

    it('rejects a token minted for another private object', async () => {
      const token = mintToken(`${privateBucket}/table/a`);

      const error = await getError(() => service.readLocalFile(`${privateBucket}/table/b`, token));

      expect(error?.message).toBe('Invalid token');
      expect(localStorage.read).not.toHaveBeenCalled();
    });

    it('serves a private object with the token minted for it', async () => {
      const path = `${privateBucket}/table/a`;
      const token = mintToken(path, { 'Content-Type': 'image/png' });

      const { headers } = await service.readLocalFile(path, token);

      expect(headers).toEqual({ 'Content-Type': 'image/png' });
      expect(localStorage.read).toHaveBeenCalledWith(path);
      expect(findUnique).not.toHaveBeenCalled();
    });

    it('forces a download for active content whatever the token says', async () => {
      const path = `${privateBucket}/table/a`;

      const plain = await service.readLocalFile(
        path,
        mintToken(path, { 'Content-Type': 'image/svg+xml' })
      );
      expect(plain.headers['Content-Disposition']).toBe('attachment');

      const inline = await service.readLocalFile(
        path,
        mintToken(path, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Disposition': 'inline; filename="page.html"',
        })
      );
      expect(inline.headers['Content-Disposition']).toBe('attachment; filename="page.html"');
    });

    it('never serves backend-only prefixes, even with a token sealed to them', async () => {
      for (const dir of [
        'record-history',
        'record-removal',
        'workflow-run',
        'audit-log',
        'artifact',
      ]) {
        const path = `${privateBucket}/${dir}/v1/tbl/_stats.json`;
        const error = await getError(() => service.readLocalFile(path, mintToken(path)));
        expect(error?.message).toBe('Invalid path');
        expect(error?.status).toBe(400);
      }
      expect(localStorage.read).not.toHaveBeenCalled();
    });

    it('serves a public object from its attachment row with its real mimetype', async () => {
      findUnique.mockResolvedValue({ mimetype: 'image/png' });

      const { headers } = await service.readLocalFile(`${publicBucket}/avatar/usr1`);

      expect(findUnique).toHaveBeenCalledWith({ where: { token: 'usr1', deletedTime: null } });
      expect(headers).toEqual({ 'Content-Type': 'image/png' });
      expect(localStorage.read).toHaveBeenCalledWith(`${publicBucket}/avatar/usr1`);
    });

    it('rejects a public path without a live attachment row', async () => {
      findUnique.mockResolvedValue(null);

      const error = await getError(() => service.readLocalFile(`${publicBucket}/avatar/usr1`));

      expect(error?.message).toBe('Invalid path');
      expect(error?.status).toBe(400);
      expect(localStorage.read).not.toHaveBeenCalled();
    });
  });

  describe('notify', () => {
    const signatureKey = 'attachment:signature:token' as const;
    const stored = {
      token: 'token',
      size: 5,
      mimetype: 'image/png',
      width: 2,
      height: 3,
      path: 'table/token',
    };
    const cropJob = {
      token: 'token',
      path: 'table/token',
      mimetype: 'image/png',
      height: 3,
      bucket: 'private-bucket',
    };
    const findUnique = vi.fn();
    const createManyAndReturn = vi.fn();
    const findUniqueOrThrow = vi.fn();

    const mockUploadedImage = () => {
      const url = '/private-bucket/table/token';
      const getObjectMeta = vi.spyOn(service.storageAdapter, 'getObjectMeta').mockResolvedValue({
        hash: 'hash',
        size: 5,
        mimetype: 'image/png',
        width: 2,
        height: 3,
        url,
      });
      const getObjectUrl = vi.spyOn(service.storageAdapter, 'getObjectUrl').mockReturnValue(url);
      vi.spyOn(service['attachmentsStorageService'], 'getPreviewUrlByPath').mockResolvedValue(
        'https://storage.example.com/preview'
      );
      const cropAdd = vi
        .spyOn(service['attachmentsCropQueueProcessor'].queue, 'add')
        .mockResolvedValue(undefined as never);
      return { getObjectMeta, getObjectUrl, cropAdd };
    };

    beforeEach(async () => {
      findUnique.mockReset().mockResolvedValue(null);
      createManyAndReturn.mockReset().mockResolvedValue([stored]);
      findUniqueOrThrow.mockReset().mockResolvedValue(stored);
      Object.assign(service['prismaService'], {
        txClient: () => ({ attachments: { findUnique, createManyAndReturn, findUniqueOrThrow } }),
      });
      await service['cacheService'].set(
        signatureKey,
        { path: 'table/token', bucket: 'private-bucket', contentLength: 5 },
        60
      );
    });

    it('holds the stored object to the size its signature declared', async () => {
      const getObjectMeta = vi
        .spyOn(service.storageAdapter, 'getObjectMeta')
        .mockRejectedValue(new UploadSizeMismatchException());
      const deleteFile = vi.spyOn(service.storageAdapter, 'deleteFile').mockResolvedValue();

      const error = await getError(() => service.notify('token'));

      expect(error).toBeInstanceOf(UploadSizeMismatchException);
      expect(getObjectMeta).toHaveBeenCalledWith('private-bucket', 'table/token', 'token', 5);
      // The oversized object must not stay in the bucket, nor the token stay usable.
      expect(deleteFile).toHaveBeenCalledWith('private-bucket', 'table/token');
      expect(await service['cacheService'].get(signatureKey)).toBeFalsy();
      expect(createManyAndReturn).not.toHaveBeenCalled();
    });

    it('keeps the object when reading its meta fails for another reason', async () => {
      vi.spyOn(service.storageAdapter, 'getObjectMeta').mockRejectedValue(
        new Error('storage down')
      );
      const deleteFile = vi.spyOn(service.storageAdapter, 'deleteFile').mockResolvedValue();

      await expect(service.notify('token')).rejects.toThrow('storage down');

      expect(deleteFile).not.toHaveBeenCalled();
      expect(await service['cacheService'].get(signatureKey)).toBeTruthy();
    });

    it('answers a retried notify with the stored attachment and queues its crop job again', async () => {
      const { getObjectMeta, getObjectUrl, cropAdd } = mockUploadedImage();
      // The first notify stored the attachment but could not queue its crop job.
      cropAdd.mockRejectedValueOnce(new Error('queue down'));
      await expect(service.notify('token')).rejects.toThrow('queue down');
      findUnique.mockResolvedValue(stored);
      // The object was written again under its signed url and no longer matches the signature.
      getObjectMeta.mockClear().mockRejectedValue(new UploadSizeMismatchException());
      const deleteFile = vi.spyOn(service.storageAdapter, 'deleteFile').mockResolvedValue();

      const retried = await service.notify('token');

      expect(retried).toEqual({
        ...stored,
        url: '/private-bucket/table/token',
        presignedUrl: 'https://storage.example.com/preview',
      });
      expect(getObjectMeta).not.toHaveBeenCalled();
      expect(deleteFile).not.toHaveBeenCalled();
      expect(getObjectUrl).toHaveBeenCalledWith('private-bucket', 'table/token', 'image/png');
      expect(cropAdd).toHaveBeenCalledTimes(2);
      expect(cropAdd).toHaveBeenLastCalledWith('attachment_crop_image', cropJob);
    });

    it('answers a notify that raced another one with the attachment the other stored', async () => {
      const { getObjectMeta, cropAdd } = mockUploadedImage();
      // Its own read differs from the stored row, so the answer shows which one it is.
      getObjectMeta.mockResolvedValue({
        hash: 'hash',
        size: 5,
        mimetype: 'image/png',
        width: 4,
        height: 6,
        url: '/private-bucket/table/token',
      });
      // The other notify stored the attachment first, so this insert is skipped.
      createManyAndReturn.mockResolvedValue([]);

      const result = await service.notify('token');

      expect(result).toMatchObject({ width: 2, height: 3 });
      expect(cropAdd).toHaveBeenCalledWith('attachment_crop_image', cropJob);
    });
  });

  describe('signature', () => {
    it('remembers the declared size for notify', async () => {
      vi.spyOn(service.storageAdapter, 'presigned').mockResolvedValue({
        url: 'https://storage.example.com/put',
        path: 'table/signed',
        token: 'signed',
        uploadMethod: 'put',
        requestHeaders: {},
      });

      await service.signature({
        type: UploadType.Table,
        contentType: 'text/plain',
        contentLength: 7,
      });

      expect(await service['cacheService'].get('attachment:signature:signed')).toMatchObject({
        path: 'table/signed',
        contentLength: 7,
      });
    });
  });

  describe('assertShareCanUpload', () => {
    const findMany = vi.fn();
    let permissions: string[];
    const shareInfo = (view: Record<string, unknown> | undefined) =>
      ({ shareId: 'shrShared', tableId: 'tblShared', view }) as never;
    const form = { id: 'viwForm', type: ViewType.Form, columnMeta: { fldFile: { visible: true } } };
    const grid = { id: 'viwGrid', type: ViewType.Grid, columnMeta: { fldFile: {} } };

    beforeEach(() => {
      findMany.mockReset().mockResolvedValue([{ id: 'fldFile' }]);
      permissions = ['record|read'];
      Object.assign(service['prismaService'], { txClient: () => ({ field: { findMany } }) });
      Object.assign(service['cls'], {
        get: (key: string) => (key === 'permissions' ? permissions : undefined),
      });
    });

    it('lets a form that shows an attachment field upload table attachments', async () => {
      await expect(
        service.assertShareCanUpload(shareInfo(form), UploadType.Table)
      ).resolves.toBeUndefined();
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ tableId: 'tblShared', type: FieldType.Attachment }),
        })
      );
    });

    it('refuses a read-only grid share', async () => {
      const error = await getError(() =>
        service.assertShareCanUpload(shareInfo(grid), UploadType.Table)
      );

      expect(error?.status).toBe(403);
    });

    it('lets a share with editing on upload when its view shows an attachment field', async () => {
      permissions = ['record|read', 'record|update'];

      await expect(
        service.assertShareCanUpload(shareInfo(grid), UploadType.Table)
      ).resolves.toBeUndefined();
    });

    it('refuses any other upload type, even on a form', async () => {
      const error = await getError(() =>
        service.assertShareCanUpload(shareInfo(form), UploadType.Avatar)
      );

      expect(error?.status).toBe(403);
      expect(findMany).not.toHaveBeenCalled();
    });

    it('lets an editable include-hidden-fields share upload into a hidden attachment field', async () => {
      permissions = ['record|read', 'record|update'];
      const hiddenGrid = {
        id: 'viwGrid',
        type: ViewType.Grid,
        columnMeta: { fldFile: { hidden: true } },
        shareMeta: { includeHiddenField: true },
      };

      await expect(
        service.assertShareCanUpload(shareInfo(hiddenGrid), UploadType.Table)
      ).resolves.toBeUndefined();
    });

    it('refuses an anonymous visitor of a login-required form', async () => {
      Object.assign(service['cls'], {
        get: (key: string) =>
          key === 'permissions' ? permissions : key === 'user.id' ? ANONYMOUS_USER_ID : undefined,
      });
      const loginForm = {
        shareId: 'shrShared',
        tableId: 'tblShared',
        view: form,
        shareMeta: { submit: { requireLogin: true } },
      } as never;

      const error = await getError(() => service.assertShareCanUpload(loginForm, UploadType.Table));

      expect(error?.status).toBe(403);
    });

    it('still lets a signed-in visitor of a login-required form upload', async () => {
      Object.assign(service['cls'], {
        get: (key: string) =>
          key === 'permissions' ? permissions : key === 'user.id' ? 'usrSignedIn' : undefined,
      });
      const loginForm = {
        shareId: 'shrShared',
        tableId: 'tblShared',
        view: form,
        shareMeta: { submit: { requireLogin: true } },
      } as never;

      await expect(
        service.assertShareCanUpload(loginForm, UploadType.Table)
      ).resolves.toBeUndefined();
    });
  });
});

describe('shareCanUploadAttachments', () => {
  const view = (
    type: ViewType,
    columnMeta: Record<string, unknown>,
    options?: { includeHiddenField?: boolean }
  ) =>
    ({
      view: {
        id: 'viwX',
        type,
        columnMeta,
        ...(options?.includeHiddenField ? { shareMeta: { includeHiddenField: true } } : {}),
      },
    }) as never;

  it.each([
    [
      'a form showing the attachment field',
      ViewType.Form,
      { fldFile: { visible: true } },
      false,
      true,
    ],
    ['a form that hides it', ViewType.Form, { fldFile: { visible: false } }, false, false],
    ['a form without it in its columns', ViewType.Form, {}, false, false],
    ['a read-only grid', ViewType.Grid, { fldFile: {} }, false, false],
    ['an editable grid', ViewType.Grid, { fldFile: {} }, true, true],
    [
      'an editable grid hiding the field',
      ViewType.Grid,
      { fldFile: { hidden: true } },
      true,
      false,
    ],
    // Kanban/gallery hide with `visible: false`, so the grid-only `hidden` check used to pass them.
    [
      'an editable gallery hiding the field',
      ViewType.Gallery,
      { fldFile: { visible: false } },
      true,
      false,
    ],
    [
      'an editable gallery showing the field',
      ViewType.Gallery,
      { fldFile: { visible: true } },
      true,
      true,
    ],
    [
      'an editable kanban hiding the field',
      ViewType.Kanban,
      { fldFile: { visible: false } },
      true,
      false,
    ],
  ])('%s', (_label, type, columnMeta, canEdit, expected) => {
    expect(shareCanUploadAttachments(view(type, columnMeta), ['fldFile'], canEdit)).toBe(expected);
  });

  it('lets an editable share with include-hidden-fields upload into a hidden attachment field', () => {
    const hiddenGrid = view(
      ViewType.Grid,
      { fldFile: { hidden: true } },
      { includeHiddenField: true }
    );
    expect(shareCanUploadAttachments(hiddenGrid, ['fldFile'], true)).toBe(true);
    // still needs editing on
    expect(shareCanUploadAttachments(hiddenGrid, ['fldFile'], false)).toBe(false);
  });

  it('refuses a share whose table has no attachment field', () => {
    expect(
      shareCanUploadAttachments(view(ViewType.Form, { fldFile: { visible: true } }), [], true)
    ).toBe(false);
  });

  it('refuses a share without a view', () => {
    expect(shareCanUploadAttachments({ view: undefined } as never, ['fldFile'], true)).toBe(false);
  });
});
