// Unit tests for app icons, favicon, brand logo SVG and Web App Manifest metadata assets.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import manifest from './manifest.ts';

const ROOT = process.cwd();
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(buffer: Buffer): { width: number; height: number } {
  expect(buffer.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  expect(buffer.subarray(12, 16).toString('ascii')).toBe('IHDR');
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function assertAcousticBarsSvg(svg: string) {
  expect(svg).toContain('viewBox="0 0 64 64"');
  expect(svg).toContain('<linearGradient');
  expect(svg).toContain('#2E6AD2');
  expect(svg).toContain('#1D4B9A');
  expect(svg).toContain('#9FC2FF');
  expect(svg.match(/<rect\b/g)).toHaveLength(6);
  expect(svg.match(/<circle\b/g)).toHaveLength(1);
  expect(svg).not.toMatch(/<text\b[^>]*>\s*v\s*<\/text>/);
}

describe('brand and metadata icon assets', () => {
  it('provides valid PNG icons with exact dimensions', () => {
    const cases = [
      { file: 'src/app/apple-icon.png', width: 180, height: 180 },
      { file: 'public/icons/icon-192.png', width: 192, height: 192 },
      { file: 'public/icons/icon-512.png', width: 512, height: 512 },
    ];

    for (const { file, width, height } of cases) {
      const buffer = readFileSync(path.join(ROOT, file));
      expect(readPngDimensions(buffer), file).toEqual({ width, height });
    }
  });

  it('provides a multi-size favicon.ico with valid 16x16 and 32x32 PNG frames', () => {
    const buffer = readFileSync(path.join(ROOT, 'src/app/favicon.ico'));
    expect(buffer.readUInt16LE(0)).toBe(0);
    expect(buffer.readUInt16LE(2)).toBe(1);
    expect(buffer.readUInt16LE(4)).toBe(2);

    const expectedSizes = [16, 32];
    for (let i = 0; i < expectedSizes.length; i += 1) {
      const base = 6 + i * 16;
      const width = buffer.readUInt8(base) || 256;
      const height = buffer.readUInt8(base + 1) || 256;
      const size = buffer.readUInt32LE(base + 8);
      const offset = buffer.readUInt32LE(base + 12);
      expect(width).toBe(expectedSizes[i]);
      expect(height).toBe(expectedSizes[i]);

      const frame = buffer.subarray(offset, offset + size);
      expect(readPngDimensions(frame)).toEqual({
        width: expectedSizes[i],
        height: expectedSizes[i],
      });
    }
  });

  it('renders the V-shaped acoustic bars mark in icon.svg and vexto-logo.svg', () => {
    const iconSvg = readFileSync(path.join(ROOT, 'src/app/icon.svg'), 'utf8');
    assertAcousticBarsSvg(iconSvg);
    expect(iconSvg).toContain('rx="15"');

    const logoSvg = readFileSync(path.join(ROOT, 'public/vexto-logo.svg'), 'utf8');
    assertAcousticBarsSvg(logoSvg);
    expect(logoSvg).toContain('prefers-color-scheme: dark');
    expect(logoSvg).toContain('#26344b');
    expect(logoSvg).toContain('#e2e9f4');
    expect(logoSvg).toContain('>vexto</text>');
  });

  it('declares a valid Web App Manifest referencing existing public icon files', () => {
    const data = manifest();
    expect(data.name).toBe('vexto');
    expect(data.short_name).toBe('vexto');
    expect(data.start_url).toBe('/');
    expect(data.display).toBe('standalone');
    expect(data.background_color).toBe('#f4f6f9');
    expect(data.theme_color).toBe('#245ab8');
    expect(data.icons).toEqual([
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
    ]);

    for (const icon of data.icons ?? []) {
      const filePath = path.join(ROOT, 'public', icon.src.replace(/^\//, ''));
      expect(existsSync(filePath), icon.src).toBe(true);
    }
  });
});
