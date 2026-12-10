import { Transform } from 'node:stream';
import { UploadSizeMismatchException } from './plugins/adapter';

/**
 * A pass-through that holds an upload body to the length that was declared for it.
 *
 * A Content-Length header does not bound what the HTTP client writes. Bytes past it still go out
 * on the connection, where the storage reads them as the start of the next request, and a body
 * that stops short leaves the request waiting. This stream fails in both cases instead.
 *
 * The chunk that completes the declared length is only released once the source has ended, so a
 * body that runs over never reaches the storage as a complete, shorter object.
 */
export const createDeclaredLengthStream = (declaredLength: number): Transform => {
  let received = 0;
  let completing: Buffer | undefined;

  return new Transform({
    // NaN or Infinity would compare false both ways and let every byte through.
    construct(callback) {
      callback(
        Number.isSafeInteger(declaredLength) && declaredLength >= 0
          ? null
          : new RangeError(`Declared length must be a non-negative integer: ${declaredLength}`)
      );
    },
    transform(chunk: Buffer, _encoding, callback) {
      if (chunk.length === 0) {
        callback();
        return;
      }
      received += chunk.length;
      if (received > declaredLength) {
        callback(new UploadSizeMismatchException());
        return;
      }
      if (received === declaredLength) {
        completing = chunk;
        callback();
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (received !== declaredLength) {
        callback(new UploadSizeMismatchException());
        return;
      }
      callback(null, completing);
    },
  });
};
