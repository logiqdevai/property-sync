import sharp = require('sharp');
import {
  toEstateWebImageBuffer,
  toEstateWebImageFilename,
} from './estateweb-image-format.util';

describe('estateweb image format', () => {
  const pixels = () =>
    sharp({
      create: { width: 4, height: 4, channels: 3, background: '#336699' },
    });

  it('converts WebP to JPEG', async () => {
    const webp = await pixels().webp().toBuffer();
    const out = await toEstateWebImageBuffer(webp);
    expect(out[0]).toBe(0xff);
    expect(out[1]).toBe(0xd8);
    expect((await sharp(out).metadata()).format).toBe('jpeg');
  });

  it('leaves JPEG and PNG untouched', async () => {
    const jpeg = await pixels().jpeg().toBuffer();
    const png = await pixels().png().toBuffer();
    expect(await toEstateWebImageBuffer(jpeg)).toBe(jpeg);
    expect(await toEstateWebImageBuffer(png)).toBe(png);
  });

  it('renames only a .webp extension', () => {
    expect(toEstateWebImageFilename('69322-123.webp')).toBe('69322-123.jpg');
    expect(toEstateWebImageFilename('69322-123.WEBP')).toBe('69322-123.jpg');
    expect(toEstateWebImageFilename('69322-123.png')).toBe('69322-123.png');
  });
});
