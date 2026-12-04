import jschardet from 'jschardet';

const detectionPrefixBytes = 64 * 1024;
// A UTF-8 character can require up to three continuation bytes after the prefix.
export const csvEncodingSampleSize = detectionPrefixBytes + 3;

/** Detect the encoding of the same byte prefix used by the server-side CSV preview. */
export function detectCsvEncoding(bytes: Uint8Array): string {
  const sample = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    Math.min(bytes.byteLength, csvEncodingSampleSize)
  );
  const prefix = sample.subarray(0, detectionPrefixBytes);
  const encoding = jschardet.detect(prefix).encoding?.toLowerCase();
  if (!encoding || encoding === 'ascii' || encoding === 'utf-8') return 'utf-8';

  // Include only continuation bytes so the decoder either finishes the last
  // character in the prefix or rejects it, including at EOF.
  let end = prefix.length;
  while (end < sample.length && (sample[end] & 0xc0) === 0x80) end++;
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(sample.subarray(0, end));
    return utf8.length < end ? 'utf-8' : encoding;
  } catch {
    return encoding;
  }
}
