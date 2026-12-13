import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerRunsDir } from '../../src/sessions/index';
import { gcCandidates, humanBytes, runGc } from '../../src/sessions/gc';
import { acquireSessionLock } from '../../src/sessions/lock';

const DAY = 86_400_000;

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'parmanu-gc-home-'));
  const runs = mkdtempSync(join(tmpdir(), 'parmanu-gc-runs-'));
  const env = { ANU_HOME: home };
  registerRunsDir(env, runs);
  const now = Date.now();
  const make = (id: string, ageMs: number, body = 'x'.repeat(100)) => {
    const dir = join(runs, id);
    mkdirSync(dir, { recursive: true });
    const f = join(dir, 'session.jsonl');
    writeFileSync(f, body);
    const t = new Date(now - ageMs);
    utimesSync(f, t, t);
    return dir;
  };
  return { env, runs, now, make };
}

describe('gc', () => {
  test('only sessions untouched past the threshold are candidates, with their size', () => {
    const s = setup();
    s.make('old-run', 40 * DAY);
    s.make('new-run', 2 * DAY);
    const c = gcCandidates(s.env, { days: 30, now: s.now });
    expect(c.map((x) => x.id)).toEqual(['old-run']);
    expect(c[0]!.bytes).toBe(100);
  });

  test('a session touched within the last hour is never taken, even at zero days', () => {
    const s = setup();
    s.make('just-now', 5 * 60_000);
    s.make('yesterday', DAY);
    expect(gcCandidates(s.env, { days: 0, now: s.now }).map((x) => x.id)).toEqual(['yesterday']);
  });

  test('the current session is excluded by id', () => {
    const s = setup();
    s.make('old-run', 40 * DAY);
    expect(gcCandidates(s.env, { days: 30, now: s.now, currentId: 'old-run' })).toEqual([]);
  });

  test('one refused session does not abandon the rest of the sweep', () => {
    const s = setup();
    s.make('bad-run', 40 * DAY);
    s.make('good-run', 41 * DAY);
    const trashed: string[] = [];
    const r = runGc(s.env, {
      days: 30,
      now: s.now,
      dryRun: false,
      trash: (p) => {
        if (p.includes('bad-run')) throw new Error('no trash binary');
        trashed.push(p);
      },
    });
    expect(r.removed).toEqual(['good-run']);
    expect(r.failed).toEqual([{ id: 'bad-run', error: 'no trash binary' }]);
    expect(trashed).toHaveLength(1);
  });

  test('a dry run removes nothing; --yes trashes exactly the candidates', () => {
    const s = setup();
    const dir = s.make('old-run', 40 * DAY);
    const trashed: string[] = [];
    const trash = (p: string) => {
      trashed.push(p);
    };
    const preview = runGc(s.env, { days: 30, now: s.now, trash });
    expect(preview.dryRun).toBe(true);
    expect(preview.removed).toEqual([]);
    expect(trashed).toEqual([]);
    const done = runGc(s.env, { days: 30, now: s.now, dryRun: false, trash });
    expect(done.removed).toEqual(['old-run']);
    expect(trashed).toEqual([dir]);
  });

  test('humanBytes formats small and large counts', () => {
    expect(humanBytes(0)).toBe('0 B');
    expect(humanBytes(512)).toBe('512 B');
    expect(humanBytes(2048)).toBe('2.0 KB');
    expect(humanBytes(5 * 1024 * 1024)).toBe('5.0 MB');
  });
});

describe('gc and the session lock', () => {
  test('a locked session is never a gc candidate, and becomes one again after release', () => {
    const s = setup();
    const dir = s.make('locked-run', 40 * DAY);
    s.make('free-run', 40 * DAY);
    const lock = acquireSessionLock(dir);
    expect(gcCandidates(s.env, { days: 30, now: s.now }).map((x) => x.id)).toEqual(['free-run']);
    lock.release();
    expect(gcCandidates(s.env, { days: 30, now: s.now }).map((x) => x.id)).toEqual(expect.arrayContaining(['locked-run', 'free-run']));
  });
});
