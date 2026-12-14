import { renameSync, rmSync, writeFileSync } from 'node:fs';

export function toStrArr(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
  if (typeof v === 'string' && v.trim()) return v.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
}

/**
 * Writes through a sibling temp file, so a crash mid-write never leaves a torn file at `path` (a torn JSON
 * reads as damaged settings or a damaged checkpoint). A failed write leaves no temp file behind either.
 */
export function writeFileAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, content);
    try {
      renameSync(tmp, path);
    } catch (e) {
      // Windows cannot rename over an existing file: only then take the old one out.
      if (process.platform !== 'win32') throw e;
      rmSync(path, { force: true });
      renameSync(tmp, path);
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
