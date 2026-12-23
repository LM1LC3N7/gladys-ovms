// -----------------------------------------------------------------------------
// What must survive a restart, in /data (the only writable place of the
// container), in ovms-state.json, readable by the container user only (0600):
//   - `salt`: random, made once. The ids of the devices are derived from it
//     (src/identity.js), so it is never replaced while the file can not be
//     read, and it is saved BEFORE any device is published;
//   - `refused`: a mark of the credentials the broker refused (two bytes,
//     each a salted and truncated digest): not sent again by themselves, even
//     after a restart. Erased as soon as credentials are accepted;
//   - `pause`: `{ failures, until }` after a broker closed the connection
//     without answering: the next tries are spaced.
// Never a user name, a password, a topic, a position. Only known keys of the
// expected shape are read back.
// -----------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';
import { chmod, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { TIMINGS } from './constants.js';

export const STATE_FILE = '/data/ovms-state.json';

const FS = { chmod, readFile, rename, stat, writeFile };

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (object, key) =>
  isObject(object) && Object.hasOwn(object, key) ? object[key] : undefined;

/** `fs`: injected by the tests (EIO, EACCES, a slow disk). */
export function fileStore(path = STATE_FILE, fs = FS) {
  // One write at a time: two saves never share the temporary file.
  let chain = Promise.resolve();
  return {
    /**
     * The saved state: null when there is none (no file, or a file that is
     * not ours: too large or not JSON). Any other error (EIO, EACCES,
     * EISDIR...) REJECTS: unreadable is not empty.
     */
    async load() {
      let size;
      try {
        size = (await fs.stat(path)).size;
      } catch (err) {
        if (err?.code === 'ENOENT') {
          return null;
        }
        throw err;
      }
      if (size > 4096) {
        return null;
      }
      const text = await fs.readFile(path, 'utf8');
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    },
    save(data) {
      const text = JSON.stringify(data);
      const write = chain.then(async () => {
        const temporary = `${path}.tmp`;
        await fs.writeFile(temporary, text, { mode: 0o600 });
        // A temporary file left by a crash keeps its mode: set it again.
        await fs.chmod(temporary, 0o600);
        await fs.rename(temporary, path);
      });
      chain = write.catch(() => {});
      return write;
    },
  };
}

/** For the tests: the same JSON round trip as the file; `failing` refuses every save. */
export function memoryStore(initial = null, { failing = false } = {}) {
  return {
    data: initial === null ? null : JSON.parse(JSON.stringify(initial)),
    saves: 0,
    failing,
    async load() {
      return this.data === null ? null : JSON.parse(JSON.stringify(this.data));
    },
    async save(data) {
      if (this.failing) {
        throw new Error('EROFS');
      }
      this.data = JSON.parse(JSON.stringify(data));
      this.saves += 1;
    },
  };
}

const isByte = (value) => Number.isInteger(value) && value >= 0 && value <= 255;
const longest = TIMINGS.unansweredRetry.at(-1);

/**
 * The persisted state, checked; `fresh`: there was no usable salt, the one
 * given here is new and must be saved before it is used. A clock moved or a
 * file edited by hand never gives a pause longer than its maximum.
 */
export function normalizeMemory(raw, now) {
  const saved = own(raw, 'salt');
  const usable = typeof saved === 'string' && /^[0-9a-f]{32}$/.test(saved);
  const refused = own(raw, 'refused');
  const pause = own(raw, 'pause');
  const failures = own(pause, 'failures');
  const until = own(pause, 'until');
  return {
    fresh: !usable,
    salt: usable ? saved : randomBytes(16).toString('hex'),
    refused:
      usable && Array.isArray(refused) && refused.length === 2 && refused.every(isByte)
        ? [...refused]
        : null,
    pause: {
      failures: Number.isInteger(failures) && failures > 0 ? Math.min(failures, 1000) : 0,
      until: Number.isFinite(until) && until > now ? Math.min(until, now + longest) : 0,
    },
  };
}

export const serializeMemory = ({ salt, refused, pause }) => ({
  salt,
  refused,
  pause: { failures: pause.failures, until: pause.until },
});

/** The wait after the n-th pair of unanswered connections in a row (1-based). */
export const unansweredWait = (failures) =>
  TIMINGS.unansweredRetry[Math.min(Math.max(failures, 1), TIMINGS.unansweredRetry.length) - 1];
