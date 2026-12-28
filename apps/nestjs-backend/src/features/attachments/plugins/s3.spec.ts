/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable sonarjs/no-duplicate-string */
import { createHash } from 'crypto';
import { createServer } from 'node:http';
import { PassThrough, Readable } from 'stream';
import { DeleteObjectsCommand } from '@aws-sdk/client-s3';
import type { S3Client } from '@aws-sdk/client-s3';
import { Client as MinioClient } from 'minio';
import { vi } from 'vitest';
import StorageAdapter, { UploadSizeMismatchException } from './adapter';
import { AliyunStorage } from './aliyun';
import { MinioStorage } from './minio';
import { S3Storage } from './s3';
import { getFreshPreviewCacheUrl, getPreviewCacheKey, getPreviewUrlConfigSig } from './utils';

vi.mock('fs-extra');

const mockS3Config = (forcePathStyle: boolean, internalForcePathStyle?: boolean): any => ({
  provider: 'aliyun',
  publicBucket: 'public-bucket',
  privateBucket: 'private-bucket',
  privateBucketEndpoint: undefined,
  uploadMethod: 'put',
  tokenExpireIn: '6d',
  urlExpireIn: '6d',
  s3: {
    region: 'oss-cn-shenzhen',
    endpoint: 'https://teable.example.com/oss',
    internalEndpoint: 'https://oss-cn-shenzhen-internal.aliyuncs.com',
    accessKey: 'mock-access-key',
    secretKey: 'mock-secret-key',
    maxSockets: 100,
    forcePathStyle,
    internalForcePathStyle,
  },
});

// This package targets ES2022, before withResolvers is exposed by the TS library.
const promiseWithResolvers = Promise as unknown as {
  withResolvers<T>(): {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
};

describe('S3Storage forcePathStyle', () => {
  it('keeps virtual-hosted style presigned PUT url when disabled', async () => {
    const storage = new S3Storage(mockS3Config(false));
    const { url } = await storage.presigned('private-bucket', 'table/attachment', {
      contentType: 'text/plain',
      contentLength: 10,
      hash: 'hash a b',
    });
    const parsed = new URL(url);
    expect(parsed.host).toBe('private-bucket.teable.example.com');
    expect(parsed.pathname).toBe('/oss/table/attachment/hash%20a%20b');
    expect(parsed.searchParams.get('X-Amz-Signature')).toBeTruthy();
  });

  it('generates path style presigned PUT url when enabled', async () => {
    const storage = new S3Storage(mockS3Config(true));
    const { url } = await storage.presigned('private-bucket', 'table/attachment', {
      contentType: 'text/plain',
      contentLength: 10,
      hash: 'hash a b',
    });
    const parsed = new URL(url);
    expect(parsed.host).toBe('teable.example.com');
    expect(parsed.pathname).toBe('/oss/private-bucket/table/attachment/hash%20a%20b');
    expect(parsed.searchParams.get('X-Amz-Signature')).toBeTruthy();
  });

  it('generates path style preview url when enabled', async () => {
    const storage = new S3Storage(mockS3Config(true));
    const url = await storage.getPreviewUrl('private-bucket', 'table/attachment/preview', 60);
    const parsed = new URL(url);
    expect(parsed.host).toBe('teable.example.com');
    expect(parsed.pathname).toBe('/oss/private-bucket/table/attachment/preview');
  });

  it('keeps internal presigned url on the internal endpoint without path style', async () => {
    const storage = new S3Storage(mockS3Config(true));
    const { url } = await storage.presigned('private-bucket', 'table/attachment', {
      contentType: 'text/plain',
      contentLength: 10,
      hash: 'internal-hash',
      internal: true,
    });
    const parsed = new URL(url);
    expect(parsed.host).toBe('private-bucket.oss-cn-shenzhen-internal.aliyuncs.com');
    expect(parsed.pathname).toBe('/table/attachment/internal-hash');
  });

  it('applies path style to the internal client only via its own flag', async () => {
    const storage = new S3Storage(mockS3Config(false, true));
    const { url } = await storage.presigned('private-bucket', 'table/attachment', {
      contentType: 'text/plain',
      contentLength: 10,
      hash: 'internal-hash',
      internal: true,
    });
    const parsed = new URL(url);
    expect(parsed.host).toBe('oss-cn-shenzhen-internal.aliyuncs.com');
    expect(parsed.pathname).toBe('/private-bucket/table/attachment/internal-hash');
  });

  it('inherits public path-style for the internal client when sharing the endpoint', async () => {
    const config = mockS3Config(true);
    config.s3.internalEndpoint = undefined;
    const storage = new S3Storage(config);
    const { url } = await storage.presigned('private-bucket', 'table/attachment', {
      contentType: 'text/plain',
      contentLength: 10,
      hash: 'internal-hash',
      internal: true,
    });
    const parsed = new URL(url);
    expect(parsed.host).toBe('teable.example.com');
    expect(parsed.pathname).toBe('/oss/private-bucket/table/attachment/internal-hash');
  });

  it('honors internal path-style on the shared endpoint when no internal endpoint is set', async () => {
    const config = mockS3Config(false, true);
    config.s3.internalEndpoint = undefined;
    const storage = new S3Storage(config);
    const { url } = await storage.presigned('private-bucket', 'table/attachment', {
      contentType: 'text/plain',
      contentLength: 10,
      hash: 'internal-hash',
      internal: true,
    });
    const parsed = new URL(url);
    expect(parsed.host).toBe('teable.example.com');
    expect(parsed.pathname).toBe('/oss/private-bucket/table/attachment/internal-hash');
  });

  it('rejects forcePathStyle combined with privateBucketEndpoint', () => {
    const config = mockS3Config(true);
    config.privateBucketEndpoint = 'https://private.example.com';
    expect(() => new S3Storage(config)).toThrowError(
      /FORCE_PATH_STYLE cannot be combined with BACKEND_STORAGE_PRIVATE_BUCKET_ENDPOINT/
    );
  });
});

describe('preview cache config fingerprint', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps a stable per-token key regardless of config', () => {
    vi.stubEnv('BACKEND_STORAGE_S3_FORCE_PATH_STYLE', 'true');
    expect(getPreviewCacheKey('tok123')).toBe('attachment:preview:tok123');
  });

  it('changes the fingerprint when url-shaping config changes', () => {
    vi.stubEnv('BACKEND_STORAGE_S3_FORCE_PATH_STYLE', 'false');
    const virtualHostedSig = getPreviewUrlConfigSig();
    expect(getPreviewUrlConfigSig()).toBe(virtualHostedSig);

    vi.stubEnv('BACKEND_STORAGE_S3_FORCE_PATH_STYLE', 'true');
    const pathStyleSig = getPreviewUrlConfigSig();
    expect(pathStyleSig).not.toBe(virtualHostedSig);

    vi.stubEnv('BACKEND_STORAGE_S3_ENDPOINT', 'https://other-endpoint.example.com');
    const endpointSig = getPreviewUrlConfigSig();
    expect(endpointSig).not.toBe(pathStyleSig);

    vi.stubEnv('BACKEND_STORAGE_S3_SECRET_KEY', 'rotated-secret-key');
    expect(getPreviewUrlConfigSig()).not.toBe(endpointSig);
  });

  it('follows the local read-token minting key, on the local provider only', () => {
    vi.stubEnv('BACKEND_STORAGE_PROVIDER', 'local');
    vi.stubEnv('BACKEND_STORAGE_ENCRYPTION_KEY', 'k'.repeat(16));
    vi.stubEnv('BACKEND_STORAGE_ENCRYPTION_IV', 'v'.repeat(16));
    const localSig = getPreviewUrlConfigSig();

    // a pinned _OLD pair only verifies: urls minted under the current key stay valid
    vi.stubEnv('BACKEND_STORAGE_ENCRYPTION_KEY_OLD', 'o'.repeat(16));
    vi.stubEnv('BACKEND_STORAGE_ENCRYPTION_IV_OLD', 'p'.repeat(16));
    expect(getPreviewUrlConfigSig()).toBe(localSig);

    vi.stubEnv('BACKEND_STORAGE_ENCRYPTION_KEY', 'K'.repeat(16));
    expect(getPreviewUrlConfigSig()).not.toBe(localSig);

    vi.stubEnv('BACKEND_STORAGE_PROVIDER', 's3');
    const s3Sig = getPreviewUrlConfigSig();
    vi.stubEnv('BACKEND_STORAGE_ENCRYPTION_KEY', 'x'.repeat(16));
    expect(getPreviewUrlConfigSig()).toBe(s3Sig);
  });

  it('treats entries from another config or without fingerprint as stale', () => {
    const sig = getPreviewUrlConfigSig();
    expect(getFreshPreviewCacheUrl({ url: 'https://a/b', expiresIn: 60, configSig: sig })).toBe(
      'https://a/b'
    );
    expect(
      getFreshPreviewCacheUrl({ url: 'https://a/b', expiresIn: 60, configSig: 'deadbeef0000' })
    ).toBeUndefined();
    expect(getFreshPreviewCacheUrl({ url: 'https://a/b', expiresIn: 60 })).toBeUndefined();
    expect(getFreshPreviewCacheUrl(undefined)).toBeUndefined();
  });
});

describe('preview url cache-control injection', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('adds private cache-control to private-bucket preview urls (s3)', async () => {
    const storage = new S3Storage(mockS3Config(true));
    const url = await storage.getPreviewUrl('private-bucket', 'table/attachment/preview', 60);
    expect(new URL(url).searchParams.get('response-cache-control')).toBe(
      StorageAdapter.PRIVATE_PREVIEW_CACHE_CONTROL
    );
  });

  it('adds private cache-control to private-bucket preview urls (aliyun)', async () => {
    const storage = new AliyunStorage(mockS3Config(false));
    const url = await storage.getPreviewUrl('private-bucket', 'table/attachment/preview', 60);
    expect(new URL(url).searchParams.get('response-cache-control')).toBe(
      StorageAdapter.PRIVATE_PREVIEW_CACHE_CONTROL
    );
  });

  it('leaves public-bucket preview urls without response-cache-control', async () => {
    vi.stubEnv('BACKEND_STORAGE_PUBLIC_BUCKET', 'public-bucket');
    const storage = new S3Storage(mockS3Config(true));
    const url = await storage.getPreviewUrl('public-bucket', 'template/cover', 60);
    expect(new URL(url).searchParams.get('response-cache-control')).toBeNull();
  });
});

describe('preview url response-content-type override', () => {
  const respHeaders = {
    'Content-Type': 'image/png',
    'Content-Disposition': 'attachment; filename="a.png"',
  };

  it('forwards the content type override for s3', async () => {
    const storage = new S3Storage(mockS3Config(true));
    const url = await storage.getPreviewUrl('private-bucket', 'table/a', 60, respHeaders);
    expect(new URL(url).searchParams.get('response-content-type')).toBe('image/png');
  });

  it('omits response-content-type for aliyun because OSS rejects it on GET (0017-00000902)', async () => {
    const storage = new AliyunStorage(mockS3Config(false));
    const url = await storage.getPreviewUrl('private-bucket', 'table/a', 60, respHeaders);
    const params = new URL(url).searchParams;
    expect(params.get('response-content-type')).toBeNull();
    expect(params.get('response-content-disposition')).toBe('attachment; filename="a.png"');
  });
});

describe('AliyunStorage forcePathStyle', () => {
  it('keeps virtual-hosted style preview url when disabled', async () => {
    const storage = new AliyunStorage(mockS3Config(false));
    const url = await storage.getPreviewUrl('private-bucket', 'table/attachment/preview', 60);
    const parsed = new URL(url);
    expect(parsed.host).toBe('private-bucket.teable.example.com');
    expect(parsed.pathname).toBe('/oss/table/attachment/preview');
  });

  it('generates path style preview url when enabled', async () => {
    const storage = new AliyunStorage(mockS3Config(true));
    const url = await storage.getPreviewUrl('private-bucket', 'table/attachment/preview', 60);
    const parsed = new URL(url);
    expect(parsed.host).toBe('teable.example.com');
    expect(parsed.pathname).toBe('/oss/private-bucket/table/attachment/preview');
    expect(parsed.searchParams.get('X-Amz-Signature')).toBeTruthy();
  });
});

describe('S3 request checksums', () => {
  // Stops each request once headers are final, so they can be inspected without a server.
  const captureRequests = (client: S3Client) => {
    const requests: { command: string; headers: Record<string, string>; body: unknown }[] = [];
    client.middlewareStack.add(
      (_next, context) => async (args: any) => {
        requests.push({
          command: context.commandName as string,
          headers: { ...args.request.headers },
          body: args.request.body,
        });
        throw new Error('request captured');
      },
      { step: 'finalizeRequest', priority: 'low', name: 'captureRequest' }
    );
    return requests;
  };
  const checksumHeaders = (headers: Record<string, string>) =>
    Object.keys(headers).filter((h) => /^x-amz-(?:sdk-)?checksum-|^x-amz-trailer$/i.test(h));
  const checksumParams = (url: string) =>
    [...new URL(url).searchParams.keys()].filter((k) => /checksum/i.test(k));

  it('signs upload and preview urls without checksum parameters', async () => {
    const storage = new S3Storage(mockS3Config(false));
    const { url } = await storage.presigned('private-bucket', 'table/attachment', {
      contentType: 'text/plain',
      contentLength: 10,
    });
    const aliyun = new AliyunStorage(mockS3Config(false));

    expect(checksumParams(url)).toEqual([]);
    expect(checksumParams(await storage.getPreviewUrl('private-bucket', 'table/a', 60))).toEqual(
      []
    );
    expect(checksumParams(await aliyun.getPreviewUrl('private-bucket', 'table/a', 60))).toEqual([]);
  });

  it('uploads without checksum headers', async () => {
    const storage = new S3Storage(mockS3Config(false));
    const requests = captureRequests((storage as any).s3ClientPrivateNetwork);

    await expect(
      storage.uploadFile('private-bucket', 'table/a', Readable.from([Buffer.from('hello')]))
    ).rejects.toThrow('request captured');

    expect(requests.map((r) => r.command)).toEqual(['PutObjectCommand']);
    expect(checksumHeaders(requests[0].headers)).toEqual([]);
  });

  it('sends Content-MD5 instead of a CRC32 checksum on DeleteObjects', async () => {
    const storage = new S3Storage(mockS3Config(false));
    const client: S3Client = (storage as any).s3ClientPrivateNetwork;
    const requests = captureRequests(client);

    await expect(
      client.send(
        new DeleteObjectsCommand({
          Bucket: 'private-bucket',
          Delete: { Objects: [{ Key: 'table/a' }] },
        })
      )
    ).rejects.toThrow('request captured');

    const [{ headers, body }] = requests;
    expect(checksumHeaders(headers)).toEqual([]);
    expect(headers['Content-MD5']).toBe(
      createHash('md5')
        .update(body as string)
        .digest('base64')
    );
  });
});

describe('S3 download cancellation', () => {
  it('passes the caller signal to the pending GetObject request', async () => {
    const storage = new S3Storage(mockS3Config(false));
    const signal = new AbortController().signal;
    const body = Readable.from([]);
    const send = vi.fn().mockResolvedValue({ Body: body });
    Object.assign(storage, { s3ClientPrivateNetwork: { send } });
    await expect(storage.downloadFile('private-bucket', 'app/source.zip', signal)).resolves.toBe(
      body
    );
    expect(send).toHaveBeenCalledWith(expect.anything(), { abortSignal: signal });
  });
});

describe('S3 upload cancellation', () => {
  it.each(['error', 'close'] as const)(
    'cancels stalled multipart HTTP work on source %s and awaits cleanup',
    async (failure) => {
      const partStarted = promiseWithResolvers.withResolvers<void>();
      const partClosed = promiseWithResolvers.withResolvers<void>();
      const cleanupStarted = promiseWithResolvers.withResolvers<void>();
      const finishCleanup = promiseWithResolvers.withResolvers<void>();
      const deadline = promiseWithResolvers.withResolvers<never>();
      const timer = setTimeout(() => deadline.reject(new Error('upload did not cancel')), 2000);
      const requests: string[] = [];
      const server = createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`);
        request.resume();
        if (request.method === 'POST' && request.url?.includes('uploads')) {
          response.setHeader('content-type', 'application/xml');
          response.end(
            '<InitiateMultipartUploadResult><Bucket>private-bucket</Bucket><Key>table/a</Key><UploadId>test-upload</UploadId></InitiateMultipartUploadResult>'
          );
        } else if (request.method === 'PUT' && request.url?.includes('partNumber')) {
          response.once('close', () => partClosed.resolve());
          partStarted.resolve();
          // Leave the response pending until cancellation closes this HTTP request.
        } else if (request.method === 'DELETE') {
          cleanupStarted.resolve();
          void finishCleanup.promise.then(() => response.writeHead(204).end());
        } else {
          response.setHeader('etag', 'normal-upload');
          response.end();
        }
      });
      const listening = promiseWithResolvers.withResolvers<void>();
      server.once('error', listening.reject);
      server.listen(0, '127.0.0.1', () => listening.resolve());
      await listening.promise;
      const source = new PassThrough();
      const callerError = vi.fn();
      const callerClose = vi.fn();
      source.on('error', callerError);
      source.on('close', callerClose);
      let uploadPromise: Promise<unknown> | undefined;
      try {
        const address = server.address();
        if (!address || typeof address === 'string') {
          throw new Error('S3 test server has no TCP address');
        }
        const config = mockS3Config(true);
        config.s3.endpoint = `http://127.0.0.1:${address.port}`;
        config.s3.internalEndpoint = undefined;
        const storage = new S3Storage(config);
        let settled = false;
        uploadPromise = storage.uploadFileStream('private-bucket', 'table/a', source).then(
          (result) => {
            settled = true;
            return result;
          },
          (error: unknown) => {
            settled = true;
            return error;
          }
        );
        source.write(Buffer.alloc(6 * 1024 * 1024));
        await Promise.race([partStarted.promise, deadline.promise]);
        const inputError = new Error('export source failed');
        source.destroy(failure === 'error' ? inputError : undefined);

        await Promise.race([
          Promise.all([partClosed.promise, cleanupStarted.promise]),
          deadline.promise,
        ]);
        expect(settled).toBe(false);
        finishCleanup.resolve();
        const result = await Promise.race([uploadPromise, deadline.promise]);
        expect(result).toBeInstanceOf(Error);
        expect(result).toHaveProperty('message', expect.stringContaining('S3 upload failed'));
        expect(callerClose).toHaveBeenCalledOnce();
        expect(source.listeners('error')).toContain(callerError);
        expect(source.listeners('close')).toContain(callerClose);
        if (failure === 'error') {
          expect(callerError).toHaveBeenCalledWith(inputError);
        }
        expect(requests.filter((request) => request.startsWith('DELETE '))).toHaveLength(1);
        // Cancellation must not destroy the shared client or agents.
        await expect(
          Promise.race([
            storage.uploadFileStream('private-bucket', 'table/normal', Buffer.from('hello')),
            deadline.promise,
          ])
        ).resolves.toEqual({ hash: 'normal-upload', path: 'table/normal' });
        await expect(
          Promise.race([
            storage.uploadFileStream(
              'private-bucket',
              'table/readable',
              Readable.from([Buffer.from('hello')])
            ),
            deadline.promise,
          ])
        ).resolves.toEqual({ hash: 'normal-upload', path: 'table/readable' });
        const ended = Readable.from([]);
        const endedEvent = promiseWithResolvers.withResolvers<void>();
        ended.once('end', () => endedEvent.resolve());
        ended.resume();
        await endedEvent.promise;
        await expect(
          Promise.race([
            storage.uploadFileStream('private-bucket', 'table/ended', ended),
            deadline.promise,
          ])
        ).resolves.toEqual({ hash: 'normal-upload', path: 'table/ended' });

        const requestsBeforeDestroyedSource = requests.length;
        const destroyed = new PassThrough();
        const destroyedClosed = promiseWithResolvers.withResolvers<void>();
        destroyed.once('close', () => destroyedClosed.resolve());
        destroyed.destroy(new Error('destroyed before upload'));
        await expect(
          Promise.race([
            storage.uploadFileStream('private-bucket', 'table/destroyed', destroyed),
            deadline.promise,
          ])
        ).rejects.toThrow('destroyed before upload');
        await Promise.race([destroyedClosed.promise, deadline.promise]);
        expect(requests).toHaveLength(requestsBeforeDestroyedSource);
      } finally {
        clearTimeout(timer);
        finishCleanup.resolve();
        source.destroy();
        server.closeAllConnections();
        const closed = promiseWithResolvers.withResolvers<void>();
        server.close(() => closed.resolve());
        await closed.promise;
        await uploadPromise;
      }
    }
  );

  it.each([
    ['S3', 'put'],
    ['S3', 'part'],
    ['S3', 'complete'],
    ['MinIO', 'put'],
    ['MinIO', 'complete'],
  ] as const)(
    '%s cancels a pending %s response after the source closes and awaits multipart cleanup',
    async (provider, phase) => {
      const responsePending = promiseWithResolvers.withResolvers<void>();
      const requestClosed = promiseWithResolvers.withResolvers<void>();
      const cleanupStarted = promiseWithResolvers.withResolvers<void>();
      const finishCleanup = promiseWithResolvers.withResolvers<void>();
      const sourceClosed = promiseWithResolvers.withResolvers<void>();
      const deadline = promiseWithResolvers.withResolvers<never>();
      const timer = setTimeout(
        () => deadline.reject(new Error('late upload did not cancel')),
        3000
      );
      const requests: string[] = [];
      const server = createServer((request, response) => {
        const url = new URL(request.url ?? '/', 'http://storage');
        requests.push(`${request.method} ${request.url}`);
        request.resume();
        if (request.method === 'GET' && url.searchParams.has('uploads')) {
          response.setHeader('content-type', 'application/xml');
          response.end(
            '<ListMultipartUploadsResult><IsTruncated>false</IsTruncated></ListMultipartUploadsResult>'
          );
        } else if (request.method === 'POST' && url.searchParams.has('uploads')) {
          response.setHeader('content-type', 'application/xml');
          response.end(
            '<InitiateMultipartUploadResult><Bucket>private-bucket</Bucket><Key>table/late</Key><UploadId>late-upload</UploadId></InitiateMultipartUploadResult>'
          );
        } else if (request.method === 'DELETE') {
          cleanupStarted.resolve();
          void finishCleanup.promise.then(() => response.writeHead(204).end());
        } else {
          const pending =
            url.pathname.endsWith('/table/late') &&
            ((phase === 'put' && request.method === 'PUT' && !url.searchParams.has('partNumber')) ||
              (phase === 'part' &&
                request.method === 'PUT' &&
                url.searchParams.has('partNumber')) ||
              (phase === 'complete' &&
                request.method === 'POST' &&
                url.searchParams.has('uploadId')));
          if (pending) {
            response.once('close', () => requestClosed.resolve());
            request.once('end', () => responsePending.resolve());
          } else {
            response.setHeader('etag', 'next-upload');
            response.end();
          }
        }
      });
      const listening = promiseWithResolvers.withResolvers<void>();
      server.once('error', listening.reject);
      server.listen(0, '127.0.0.1', () => listening.resolve());
      await listening.promise;
      const controller = new AbortController();
      const source = Readable.from([Buffer.alloc(phase === 'put' ? 10 : 6 * 1024 * 1024)]);
      source.once('close', () => sourceClosed.resolve());
      let uploadPromise: Promise<unknown> | undefined;
      try {
        const address = server.address();
        if (!address || typeof address === 'string') {
          throw new Error('S3 test server has no TCP address');
        }
        const config = mockS3Config(true);
        config.s3.endpoint = `http://127.0.0.1:${address.port}`;
        config.s3.internalEndpoint = undefined;
        config.s3.maxSockets = 1;
        config.minio = {
          endPoint: '127.0.0.1',
          port: address.port,
          useSSL: false,
          accessKey: 'test-access-key',
          secretKey: 'test-secret-key',
          region: 'us-east-1',
          partSize: 5 * 1024 * 1024,
        };
        const storage = provider === 'S3' ? new S3Storage(config) : new MinioStorage(config);
        if (storage instanceof MinioStorage) {
          storage.minioClientPrivateNetwork = new MinioClient(config.minio);
        }
        let settled = false;
        uploadPromise = storage
          .uploadFileStream('private-bucket', 'table/late', source, undefined, controller.signal)
          .then(
            (result) => {
              settled = true;
              return result;
            },
            (error: unknown) => {
              settled = true;
              return error;
            }
          );
        await Promise.race([
          Promise.all([sourceClosed.promise, responsePending.promise]),
          deadline.promise,
        ]);
        expect(source.readableEnded).toBe(true);
        expect(source.closed).toBe(true);
        controller.abort(new Error('export job cancelled after EOF'));
        await Promise.race([requestClosed.promise, deadline.promise]);
        if (phase !== 'put') {
          await Promise.race([cleanupStarted.promise, deadline.promise]);
          expect(settled).toBe(false);
        }
        finishCleanup.resolve();
        const result = await Promise.race([uploadPromise, deadline.promise]);
        expect(result).toBeInstanceOf(Error);
        expect(requests.filter((request) => request.startsWith('DELETE '))).toHaveLength(
          phase === 'put' ? 0 : 1
        );
        await expect(
          Promise.race([
            storage.uploadFileStream(
              'private-bucket',
              'table/next',
              Buffer.from('next'),
              undefined,
              new AbortController().signal
            ),
            deadline.promise,
          ])
        ).resolves.toEqual({ hash: 'next-upload', path: 'table/next' });
        const beforeAbortedUpload = requests.length;
        await expect(
          storage.uploadFileStream(
            'private-bucket',
            'table/pre-aborted',
            Buffer.from('skip'),
            undefined,
            controller.signal
          )
        ).rejects.toThrow('export job cancelled after EOF');
        expect(requests).toHaveLength(beforeAbortedUpload);
      } finally {
        clearTimeout(timer);
        finishCleanup.resolve();
        controller.abort();
        source.destroy();
        server.closeAllConnections();
        const closed = promiseWithResolvers.withResolvers<void>();
        server.close(() => closed.resolve());
        await closed.promise;
        await uploadPromise;
      }
    }
  );
});

describe('S3Storage getObjectMeta', () => {
  it('still returns the object meta when sharp cannot read the image dimensions', async () => {
    // libheif rejects some iPhone HEICs at the header ("Too many auxiliary
    // image references"); the upload must not fail on that, the crop job has
    // its own decoder.
    const storage = new S3Storage(mockS3Config(false));
    const send = vi.fn(async (command: { constructor: { name: string } }) => {
      if (command.constructor.name === 'HeadObjectCommand') {
        return { ContentLength: 2282614, ContentType: 'image/heic', ETag: 'etag' };
      }
      return { Body: Readable.from([Buffer.from('not an image at all')]) };
    });
    (storage as any).s3ClientPrivateNetwork = { send };

    const meta = await storage.getObjectMeta('private-bucket', 'table/photo.heic');

    expect(meta).toEqual({
      hash: 'etag',
      size: 2282614,
      mimetype: 'image/heic',
      url: '/private-bucket/table/photo.heic',
    });
  });

  it('refuses an object of another size than declared, before reading its body', async () => {
    const storage = new S3Storage(mockS3Config(false));
    const send = vi.fn(async (_command: { constructor: { name: string } }) => ({
      ContentLength: 5,
      ContentType: 'image/png',
      ETag: 'etag',
    }));
    (storage as any).s3ClientPrivateNetwork = { send };

    await expect(
      storage.getObjectMeta('private-bucket', 'table/photo.png', 'token', 3)
    ).rejects.toBeInstanceOf(UploadSizeMismatchException);
    expect(send.mock.calls.map(([command]) => command.constructor.name)).toEqual([
      'HeadObjectCommand',
    ]);
  });
});

describe('S3Storage listObjects', () => {
  it('lists one page after a key when asked for maxKeys', async () => {
    const storage = new S3Storage(mockS3Config(false));
    const send = vi.fn(async () => ({
      Contents: [{ Key: 'p/b', Size: 2 }],
      IsTruncated: true,
      NextContinuationToken: 'next',
    }));
    (storage as any).s3ClientPrivateNetwork = { send };

    const { objects } = await storage.listObjects('bucket', 'p/', {
      startAfter: 'p/a',
      maxKeys: 1,
    });

    expect(objects).toEqual([{ key: 'p/b', size: 2, etag: undefined, lastModified: undefined }]);
    expect(send).toHaveBeenCalledTimes(1);
    expect((send.mock.calls[0] as any)[0].input).toMatchObject({
      Prefix: 'p/',
      StartAfter: 'p/a',
      MaxKeys: 1,
    });
  });
});
