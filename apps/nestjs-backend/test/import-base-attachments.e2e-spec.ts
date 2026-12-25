import type { INestApplication } from '@nestjs/common';
import type { IAttachmentCellValue } from '@teable/core';
import { FieldKeyType, FieldType, getRandomString } from '@teable/core';
import type { INotifyVo } from '@teable/openapi';
import {
  UploadType,
  axios,
  createBase,
  createSpace,
  exportBase,
  getRecords,
  getTableList,
  importBase,
  permanentDeleteSpace,
  uploadAttachment,
} from '@teable/openapi';
import archiver from 'archiver';
import sharp from 'sharp';
import * as unzipper from 'unzipper';
import { createTable, initApp } from './utils/init-app';

type IArchive = [name: string, content: Buffer][];

describe('Attachments of an imported base (e2e)', () => {
  let app: INestApplication;
  let appUrl: string;
  let cookie: string;
  let spaceId: string;
  let archive: IArchive;
  let original: Buffer;
  let stored: IAttachmentCellValue[number];
  let readStored: () => Promise<{ file: Buffer; thumbnail: Buffer }>;

  const readUrl = async (url: string) => {
    const response = await fetch(new URL(url, appUrl), { headers: { cookie } });
    expect(response.status).toBe(200);
    return {
      type: response.headers.get('content-type'),
      body: Buffer.from(await response.arrayBuffer()),
    };
  };

  const getAttachment = async (tableId: string) => {
    const { records } = (await getRecords(tableId, { fieldKeyType: FieldKeyType.Name })).data;
    return (records[0].fields.File as IAttachmentCellValue)[0];
  };

  const pack = async (entries: IArchive) => {
    const zip = archiver('zip');
    const chunks: Buffer[] = [];
    zip.on('data', (chunk: Buffer) => chunks.push(chunk));
    // The writer normalizes `//`, so it goes in as `~~`; then each such name is put back whole.
    for (const [name, content] of entries) zip.append(content, { name: name.replace('//', '~~') });
    await zip.finalize();
    const packed = entries
      .filter(([name]) => name.includes('//'))
      .reduce(
        (bytes, [name]) => bytes.replaceAll(name.replace('//', '~~'), name),
        Buffer.concat(chunks).toString('latin1')
      );
    return Buffer.from(packed, 'latin1');
  };

  /** The archive as another instance would send it: nothing it names is known here. */
  const fromElsewhere = (token: string, thumbnailKey = token) =>
    archive.map(([name, content]): IArchive[number] => {
      const key = name.includes('thumbnail__') ? thumbnailKey : token;
      const rename = (csv: string) =>
        csv
          .replace(new RegExp(`^\\w+(?=,${stored.token},)`, 'm'), getRandomString(25))
          .replaceAll(`${stored.token}_`, `${thumbnailKey}_`)
          .replaceAll(stored.token, token);
      return [
        name.replace(stored.token, key),
        name.endsWith('.csv') ? Buffer.from(rename(content.toString())) : content,
      ];
    });

  const importArchive = async (entries: IArchive) => {
    const body = await pack(entries);
    const contentType = 'application/zip';
    const { data: signature } = await axios.post('/attachments/signature', {
      contentType,
      contentLength: body.length,
      type: UploadType.Import,
    });
    const upload = await fetch(new URL(signature.url, appUrl), {
      method: signature.uploadMethod,
      headers: [
        ['cookie', cookie],
        ['content-type', contentType],
      ],
      body,
    });
    expect(upload.ok).toBe(true);
    const { data: notify } = await axios.post<INotifyVo>(`/attachments/notify/${signature.token}`);
    const { base } = (await importBase({ spaceId, notify })).data;
    return (await getTableList(base.id)).data[0].id;
  };

  beforeAll(async () => {
    const ctx = await initApp();
    ({ app, appUrl, cookie } = ctx);
    spaceId = (await createSpace({ name: 'import attachments' })).data.id;
    const base = (await createBase({ spaceId, name: 'source' })).data;
    const table = await createTable(base.id, {
      name: 'files',
      fields: [
        { name: 'Name', type: FieldType.SingleLineText },
        { name: 'File', type: FieldType.Attachment },
      ],
      records: [{ fields: { Name: 'a' } }],
    });
    original = await sharp({
      create: { width: 900, height: 900, channels: 3, background: 'red' },
    })
      .png()
      .toBuffer();
    const fieldId = table.fields.find(({ name }) => name === 'File')!.id;
    await uploadAttachment(table.id, table.records[0].id, fieldId, original, {
      filename: 'a.png',
      contentType: 'image/png',
    });
    await vi.waitFor(
      async () => {
        stored = await getAttachment(table.id);
        expect(stored.smThumbnailUrl).toContain('_sm');
      },
      { timeout: 20_000, interval: 250 }
    );
    readStored = async () => {
      const { presignedUrl, smThumbnailUrl } = await getAttachment(table.id);
      return {
        file: (await readUrl(presignedUrl!)).body,
        thumbnail: (await readUrl(smThumbnailUrl!)).body,
      };
    };

    const { previewUrl } = (await exportBase(base.id)).data as unknown as { previewUrl: string };
    const { files } = await unzipper.Open.buffer((await readUrl(previewUrl)).body);
    archive = [];
    for (const file of files) {
      if (file.type === 'File') archive.push([file.path, await file.buffer()]);
    }
  });

  afterAll(async () => {
    await permanentDeleteSpace(spaceId);
    await app.close();
  });

  it('brings a new file and its thumbnails along', async () => {
    const token = getRandomString(stored.token.length);

    const imported = await getAttachment(await importArchive(fromElsewhere(token)));

    expect(imported.token).toBe(token);
    expect((await readUrl(imported.presignedUrl!)).body.equals(original)).toBe(true);
    const thumbnail = await readUrl(imported.smThumbnailUrl!);
    expect(imported.smThumbnailUrl).toContain(`${token}_sm.webp`);
    expect(thumbnail.type).toBe('image/webp');
    expect((await sharp(thumbnail.body).metadata()).format).toBe('webp');
  });

  it('keeps the files already stored', async () => {
    const before = await readStored();
    const { token } = stored;
    const content = Buffer.from('other content');

    await importArchive([
      ...archive.filter(([name]) => !name.includes(token)),
      [`attachments/${token}.png`, content],
      [`attachments//${token}.png`, content],
      [`attachments/thumbnail__${token}.png`, content],
      [`attachments/thumbnail__${token}_sm.webp.webp`, content],
      [`attachments/thumbnail__${token}_lg.webp.html`, content],
    ]);

    const after = await readStored();
    expect(after.file.equals(before.file)).toBe(true);
    expect(after.thumbnail.equals(before.thumbnail)).toBe(true);
  });

  it('keeps the thumbnails stored apart from their file, as older versions did', async () => {
    const [token, hash] = [getRandomString(stored.token.length), getRandomString(32)];
    const tableId = await importArchive(fromElsewhere(token, hash));
    const readThumbnail = async () => {
      const { smThumbnailUrl } = await getAttachment(tableId);
      expect(smThumbnailUrl).toContain(`${hash}_sm.webp`);
      return readUrl(smThumbnailUrl!);
    };
    const before = await readThumbnail();
    const content = Buffer.from('other content');

    await importArchive([
      ...archive.filter(([name]) => !name.includes(stored.token)),
      [`attachments/${hash}.png`, content],
      [`attachments/thumbnail__${hash}_sm.webp.png`, content],
      [`attachments/thumbnail__${hash}_lg.webp.html`, content],
    ]);

    const after = await readThumbnail();
    expect(after.body.equals(before.body)).toBe(true);
    expect(after.type).toBe(before.type);
  });
});
