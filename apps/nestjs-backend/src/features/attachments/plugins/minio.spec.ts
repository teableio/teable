/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { vi } from 'vitest';
import StorageAdapter, { UploadSizeMismatchException } from './adapter';
import { MinioStorage } from './minio';

vi.mock('fs-extra');

const mockMinioConfig = (): any => ({
  provider: 'minio',
  publicBucket: 'public-bucket',
  privateBucket: 'private-bucket',
  uploadMethod: 'put',
  tokenExpireIn: '6d',
  urlExpireIn: '6d',
  minio: {
    endPoint: 'minio.example.com',
    port: 9000,
    useSSL: true,
    accessKey: 'mock-access-key',
    secretKey: 'mock-secret-key',
    region: 'us-east-1',
  },
});

describe('MinioStorage cache-control', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns Cache-Control in presigned PUT requestHeaders when policy is set', async () => {
    const storage = new MinioStorage(mockMinioConfig());
    const { requestHeaders } = await storage.presigned('public-bucket', 'template', {
      contentType: 'image/png',
      contentLength: 10,
      cacheControl: 'public, max-age=31536000, immutable',
    });
    expect(requestHeaders['Cache-Control']).toBe('public, max-age=31536000, immutable');
  });

  it('omits Cache-Control from requestHeaders when no policy applies', async () => {
    const storage = new MinioStorage(mockMinioConfig());
    const { requestHeaders } = await storage.presigned('private-bucket', 'table', {
      contentType: 'image/png',
      contentLength: 10,
    });
    expect(requestHeaders).not.toHaveProperty('Cache-Control');
  });

  it('adds private cache-control to private-bucket preview urls', async () => {
    const storage = new MinioStorage(mockMinioConfig());
    const url = await storage.getPreviewUrl('private-bucket', 'table/attachment', 60);
    expect(new URL(url).searchParams.get('response-cache-control')).toBe(
      StorageAdapter.PRIVATE_PREVIEW_CACHE_CONTROL
    );
  });

  it('leaves public-bucket preview urls without response-cache-control', async () => {
    vi.stubEnv('BACKEND_STORAGE_PUBLIC_BUCKET', 'public-bucket');
    const storage = new MinioStorage(mockMinioConfig());
    const url = await storage.getPreviewUrl('public-bucket', 'template/cover', 60);
    expect(new URL(url).searchParams.get('response-cache-control')).toBeNull();
  });
});

describe('MinioStorage getObjectMeta', () => {
  // A presigned MinIO url does not sign Content-Length, so the stored object can be any size.
  const storageWithObject = (size: number, contentType: string) => {
    const storage = new MinioStorage(mockMinioConfig());
    const statObject = vi.fn(async () => ({
      size,
      etag: 'etag',
      metaData: { 'content-type': contentType },
    }));
    const getObject = vi.fn();
    (storage as any).minioClientPrivateNetwork = { statObject, getObject };
    return { storage, getObject };
  };

  it('refuses an object of another size than declared, before reading its body', async () => {
    const { storage, getObject } = storageWithObject(5, 'image/png');

    await expect(
      storage.getObjectMeta('private-bucket', 'table/token', 'token', 3)
    ).rejects.toBeInstanceOf(UploadSizeMismatchException);
    expect(getObject).not.toHaveBeenCalled();
  });

  it('refuses a body under a signature that declared no bytes', async () => {
    const { storage } = storageWithObject(5, 'text/plain');

    await expect(
      storage.getObjectMeta('private-bucket', 'table/token', 'token', 0)
    ).rejects.toBeInstanceOf(UploadSizeMismatchException);
  });

  it('returns the meta of an object of the declared size', async () => {
    const { storage } = storageWithObject(5, 'text/plain');

    expect(await storage.getObjectMeta('private-bucket', 'table/token', 'token', 5)).toEqual({
      hash: 'etag',
      size: 5,
      mimetype: 'text/plain',
      url: '/private-bucket/table/token',
    });
  });
});
