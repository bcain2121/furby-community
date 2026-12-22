import { AppError } from './errors.js';

/** Existing avatar rules also guard artifact thumbnails; arbitrary SVG/HTML never enters an image decoder. */
export function assertStillImage(bytes: Buffer, mime: string) {
  const detected = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ? 'image/png'
    : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      ? 'image/jpeg'
      : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP'
        ? 'image/webp'
        : null;
  if (detected !== mime)
    throw new AppError(415, 'Image contents do not match the declared supported type');
  if (detected === 'image/png') {
    for (let offset = 8; offset + 12 <= bytes.length;) {
      const length = bytes.readUInt32BE(offset);
      const kind = bytes.subarray(offset + 4, offset + 8).toString('ascii');
      if (length > bytes.length - offset - 12) throw new AppError(400, 'This PNG is incomplete');
      if (kind === 'acTL') throw new AppError(415, 'Choose a still image');
      offset += length + 12;
      if (kind === 'IEND') break;
    }
  }
}
