import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createDeclaredLengthStream } from './declared-length-stream';
import { UploadSizeMismatchException } from './plugins/adapter';

const run = async (chunks: string[], declaredLength: number) => {
  const body = createDeclaredLengthStream(declaredLength);
  const emitted: Buffer[] = [];
  body.on('data', (chunk: Buffer) => emitted.push(chunk));
  const error = await pipeline(Readable.from(chunks.map((chunk) => Buffer.from(chunk))), body).then(
    () => undefined,
    (reason: unknown) => reason
  );
  return { error, emitted: Buffer.concat(emitted).toString() };
};

describe('createDeclaredLengthStream', () => {
  it('passes a body of the declared length through', async () => {
    expect(await run(['0123', '456', '789'], 10)).toEqual({
      error: undefined,
      emitted: '0123456789',
    });
  });

  it('passes an empty body declared as empty', async () => {
    expect(await run([], 0)).toEqual({ error: undefined, emitted: '' });
  });

  it('fails a body that runs over, before the declared length is complete', async () => {
    const { error, emitted } = await run(['01234', '56789', 'abcdefghij'], 10);

    expect(error).toBeInstanceOf(UploadSizeMismatchException);
    // The chunk that would have completed a 10 byte body never left.
    expect(emitted).toBe('01234');
  });

  it('emits nothing of a chunk that already exceeds the declared length', async () => {
    const { error, emitted } = await run(['0123456789abcdefghij'], 10);

    expect(error).toBeInstanceOf(UploadSizeMismatchException);
    expect(emitted).toBe('');
  });

  it('fails a body that stops short', async () => {
    const { error } = await run(['01234'], 10);

    expect(error).toBeInstanceOf(UploadSizeMismatchException);
  });

  it('fails a body for a declared length of zero', async () => {
    const { error, emitted } = await run(['0'], 0);

    expect(error).toBeInstanceOf(UploadSizeMismatchException);
    expect(emitted).toBe('');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5])(
    'fails at once for a declared length of %s',
    async (declaredLength) => {
      const { error, emitted } = await run(['0123456789'], declaredLength);

      expect(error).toBeInstanceOf(RangeError);
      expect(emitted).toBe('');
    }
  );
});
