import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { ImagePart } from '../llm/types';

/** An image waiting to go with the next message: where it came from, and its bytes. */
export interface Attachment extends ImagePart {
  name: string;
  bytes: number;
}

/** Larger files are refused: providers reject them and they fill the context. */
export const IMAGE_MAX_BYTES = 10 * 1024 * 1024;

/** The MIME type from the file's first bytes (PNG, JPEG, GIF, WebP); null for anything else. */
export function imageMime(b: Uint8Array): string | null {
  const at = (i: number, ...v: number[]) => v.every((x, k) => b[i + k] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'image/webp';
  return null;
}

/** Bytes → an attachment; throws with a reason the user can act on. */
export function toAttachment(name: string, b: Uint8Array): Attachment {
  const mime = imageMime(b);
  if (!mime) throw new Error(`${name} is not a PNG, JPEG, GIF or WebP image`);
  if (b.length > IMAGE_MAX_BYTES) throw new Error(`${name} is ${Math.round(b.length / 1024 / 1024)} MB; images over 10 MB are not sent`);
  return { name, mime, data: Buffer.from(b).toString('base64'), bytes: b.length };
}

/** @path ending in an image extension; punctuation after it (a comma, a full stop) ends the path. The
 * path may contain spaces (a dragged screenshot file), so it runs to the extension, not to whitespace. */
const IMAGE_REF = /(?:^|\s)@([^\s@][^\n@]*?\.(?:png|jpe?g|gif|webp))(?=[\s,;:!?.)\]]|$)/gi;

/**
 * A dragged or pasted path as the file system has it: narrow no-break spaces (macOS writes one before
 * AM/PM in screenshot names) read as plain spaces, terminal-escaped spaces/parens unescape, and one
 * layer of surrounding quotes comes off.
 */
export function normalizeImageRef(ref: string): string {
  let s = ref.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1);
  return s.replace(/\\([ ()])/g, '$1').replace(/[\u202f\u00a0]/g, ' ');
}

/** A WSL-style /mnt/<drive>/... path as a Windows path; anything else is returned unchanged. */
export function toLocalPath(ref: string, platform: string = process.platform): string {
  const s = normalizeImageRef(ref);
  if (platform !== 'win32') return s;
  const m = /^\/mnt\/([a-zA-Z])\/(.*)$/.exec(s);
  return m ? `${m[1]!.toUpperCase()}:\\${m[2]!.replaceAll('/', '\\')}` : s;
}

/** Spellings of one ref worth trying on disk: as typed, space/narrow-space swapped, unescaped. */
export function imageRefVariants(ref: string): string[] {
  const norm = normalizeImageRef(ref);
  const swapped = norm.replace(/ /g, '\u202f');
  return [...new Set([toLocalPath(ref), norm, swapped, ref])];
}

function findImageFile(ref: string, root: string): string | null {
  for (const v of imageRefVariants(ref)) {
    const path = isAbsolute(v) ? v : join(root, v);
    try {
      if (existsSync(path) && statSync(path).isFile()) return path;
    } catch {
      // unreadable variant: try the next spelling
    }
  }
  return null;
}

/**
 * The images a message names as @path (relative to root, or absolute). The text is sent as typed, so the model
 * sees which file each picture is; @paths that are not image files are left to the model as before.
 */
export function atImages(text: string, root: string): { images: Attachment[]; errors: string[] } {
  const images: Attachment[] = [];
  const errors: string[] = [];
  for (const m of text.matchAll(IMAGE_REF)) {
    const ref = m[1]!.trim();
    const path = findImageFile(ref, root);
    if (!path) {
      errors.push(`@${ref}: no such file`);
      continue;
    }
    try {
      images.push(toAttachment(ref, readFileSync(path)));
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return { images, errors };
}

/** Runs one clipboard reader; its stdout as bytes, or null when it is missing or found no image. */
function run(cmd: string, args: string[]): Buffer | null {
  const r = spawnSync(cmd, args, { maxBuffer: IMAGE_MAX_BYTES * 2, windowsHide: true });
  return !r.error && r.status === 0 && r.stdout?.length ? r.stdout : null;
}

const WINDOWS_CLIPBOARD = [
  'Add-Type -AssemblyName System.Windows.Forms, System.Drawing',
  '$i = [System.Windows.Forms.Clipboard]::GetImage()',
  'if ($i) { $m = New-Object System.IO.MemoryStream; $i.Save($m, [System.Drawing.Imaging.ImageFormat]::Png); [Convert]::ToBase64String($m.ToArray()) }',
].join('; ');

/** The AppleScript that writes the clipboard's image data of one class to a file. */
export const macClipboardScript = (cls: 'PNGf' | 'TIFF', file: string): string =>
  `set f to open for access POSIX file "${file}" with write permission\nwrite (the clipboard as «class ${cls}») to f\nclose access f`;

export interface MacClipboardDeps {
  osa: (script: string) => boolean;
  convert: (from: string, to: string) => boolean;
  dir?: string;
}

/**
 * The macOS clipboard image as PNG bytes: PNGf first, and when the clipboard holds only TIFF (the usual
 * case for an image copied out of Preview or a browser) that class instead, converted with sips.
 */
export function readMacClipboard(deps: MacClipboardDeps = {
  osa: (script) => {
    const r = spawnSync('osascript', ['-e', script], { windowsHide: true });
    return !r.error && r.status === 0;
  },
  convert: (from, to) => {
    const r = spawnSync('sips', ['-s', 'format', 'png', from, '--out', to], { windowsHide: true });
    return !r.error && r.status === 0;
  },
}): Uint8Array | null {
  const dir = deps.dir ?? mkdtempSync(join(tmpdir(), 'parmanu-clip-'));
  const png = join(dir, 'clip.png');
  try {
    if (deps.osa(macClipboardScript('PNGf', png)) && existsSync(png)) {
      const bytes = readFileSync(png);
      if (bytes.length) return bytes;
    }
    const tiff = join(dir, 'clip.tiff');
    if (deps.osa(macClipboardScript('TIFF', tiff)) && existsSync(tiff) && deps.convert(tiff, png) && existsSync(png)) {
      const bytes = readFileSync(png);
      return bytes.length ? bytes : null;
    }
    return null;
  } finally {
    if (!deps.dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** The clipboard's image as PNG (or what the OS tool gives), or null when it holds none. */
export function readClipboardImage(platform: string = process.platform): Uint8Array | null {
  if (platform === 'win32') {
    const out = run('powershell', ['-NoProfile', '-STA', '-Command', WINDOWS_CLIPBOARD]);
    return out ? Buffer.from(out.toString('utf8').trim(), 'base64') : null;
  }
  if (platform === 'darwin') return readMacClipboard();
  return run('wl-paste', ['--no-newline', '--type', 'image/png']) ?? run('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o']);
}
