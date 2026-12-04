import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import {
  BadRequestException,
  Body,
  Controller,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { thresholdConfig } from '../../configs/threshold.config';
import { AttachmentFileInterceptor } from './attachment-file.interceptor';

const MAX_SIZE = 1024;
const received = vi.fn();

@Controller()
class UploadController {
  @Post('upload')
  @UseInterceptors(AttachmentFileInterceptor)
  async upload(@UploadedFile() file?: Express.Multer.File, @Body('fileUrl') fileUrl?: string) {
    const content = file && fs.readFileSync(file.path, 'utf8');
    received({ file, fileUrl, content });
    if (content === 'refuse me') throw new BadRequestException('refused');
    return { size: file?.size };
  }
}

describe('AttachmentFileInterceptor', () => {
  let app: INestApplication;
  let url: string;

  const upload = (fill: (form: FormData) => void) => {
    const body = new FormData();
    fill(body);
    return fetch(url, { method: 'POST', body });
  };
  const uploadContent = (content: string) =>
    upload((form) => form.append('file', new Blob([content]), 'note.txt'));
  const temporaryPath = () => received.mock.calls[0][0].file.path as string;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [UploadController],
      providers: [
        {
          provide: thresholdConfig.KEY,
          useValue: { maxOpenapiAttachmentUploadSize: MAX_SIZE },
        },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/upload`;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    received.mockClear();
  });

  it('hands over a file on disk, up to the limit, and removes it afterwards', async () => {
    const content = 'a'.repeat(MAX_SIZE);
    const response = await uploadContent(content);
    expect(response.status).toBe(201);
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ content }));
    expect(received.mock.calls[0][0].file.buffer).toBeUndefined();
    await vi.waitFor(() => expect(fs.existsSync(temporaryPath())).toBe(false));
  });

  it('removes the file when the request fails later on', async () => {
    expect((await uploadContent('refuse me')).status).toBe(400);
    await vi.waitFor(() => expect(fs.existsSync(temporaryPath())).toBe(false));
  });

  it('cuts off a larger file before the handler runs', async () => {
    const response = await uploadContent('a'.repeat(MAX_SIZE + 1));
    expect(response.status).toBe(400);
    expect(received).not.toHaveBeenCalled();
  });

  it('takes the url of a file instead, but no pile of other fields', async () => {
    const fileUrl = 'https://example.com/note.txt';
    expect((await upload((form) => form.append('fileUrl', fileUrl))).status).toBe(201);
    expect(received).toHaveBeenCalledWith(expect.objectContaining({ fileUrl }));

    const response = await upload((form) => {
      for (let i = 0; i < 20; i++) form.append(`field-${i}`, 'x');
    });
    expect(response.status).toBe(400);
  });
});
