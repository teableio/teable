import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupSwagger } from './swagger';

describe('setupSwagger', () => {
  let app: INestApplication;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({}).compile();
    app = moduleRef.createNestApplication({ logger: false });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await app.close();
  });

  it('writes the spec file that type generation reads outside production', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    const write = vi.spyOn(fs, 'writeFileSync').mockReturnValue(undefined);
    await setupSwagger(app, 'http://localhost', false);
    expect(write).toHaveBeenCalledOnce();
    expect(String(write.mock.calls[0][0])).toMatch(/openapi\.json$/);
  });

  it('serves the docs in production without writing to the filesystem', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    });
    await setupSwagger(app, 'http://localhost', false);
    expect(write).not.toHaveBeenCalled();

    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/redocs/swagger.json`);
    expect(Object.keys((await response.json()).paths).length).toBeGreaterThan(0);
  });
});
