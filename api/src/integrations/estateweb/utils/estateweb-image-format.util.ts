// No esModuleInterop in this project: a default import would be undefined at runtime.
import sharp = require('sharp');

// The client's EstateWeb-powered websites do not show WebP photos (EstateWeb's
// own panel does, so the ad looks fine there). goldensouth 2026-11-29: 444 ads
// had every photo uploaded as .webp and showed no photos on the websites, while
// the .jpg photos the client added by hand showed normally. Everything we upload
// is therefore sent as JPEG (or PNG/GIF, which the sites already show).

function isWebp(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  );
}

/** Same filename with a .webp extension turned into .jpg. */
export function toEstateWebImageFilename(filename: string): string {
  return filename.replace(/\.webp$/i, '.jpg');
}

/**
 * Returns the bytes to upload to EstateWeb: a WebP image is converted to JPEG,
 * anything else is returned unchanged.
 */
export async function toEstateWebImageBuffer(buffer: Buffer): Promise<Buffer> {
  if (!isWebp(buffer)) return buffer;
  return sharp(buffer)
    .rotate()
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}
