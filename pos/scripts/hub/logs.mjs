// Log size limits for the hub PC, testable with an injected file system.
//
// Windows will not rename a file that another program holds open for writing (unless it was
// opened with delete sharing, which cmd.exe's `>>` does not do). So the hub's own log is
// rotated by the one program that writes it (RotatingLog, used by run-logged.mjs): it closes
// the file, renames hub.log to hub.log.1 and so on, and opens a fresh hub.log. Copy-then-
// truncate is not used: the hub would go on writing at its old position, filling the start of
// the emptied file with zero bytes. The other logs are written by short programs that open,
// append and close (the monitor, the drill, release.ps1), so the hourly step can rename them,
// or replace a .jsonl with its last 5,000 lines in one rename; a file busy at that moment is
// left alone until the next hour.
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';

export const LOG_LIMITS = { maxBytes: 20 * 1024 * 1024, keep: 10, jsonlLines: 5000 };

/** The steps that make room for a fresh `file`: drop `<file>.<keep>`, move each one up. */
export function rotationSteps(file, keep) {
  const steps = [{ op: 'unlink', path: `${file}.${String(keep)}` }];
  for (let n = keep - 1; n >= 1; n--)
    steps.push({ op: 'rename', from: `${file}.${String(n)}`, to: `${file}.${String(n + 1)}` });
  steps.push({ op: 'rename', from: file, to: `${file}.1` });
  return steps;
}

/** Apply the steps; a missing older file is fine. Throws on anything else (a busy file). */
function applySteps(steps, fs) {
  for (const s of steps) {
    try {
      if (s.op === 'unlink') fs.unlink(s.path);
      else fs.rename(s.from, s.to);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

/** The real file system, in the shape the functions here take. */
export const nodeFs = {
  size: (p) => {
    try {
      return statSync(p).size;
    } catch {
      return 0;
    }
  },
  exists: (p) => existsSync(p),
  openAppend: (p) => openSync(p, 'a'),
  write: (fd, data) => {
    writeSync(fd, data);
  },
  close: (fd) => closeSync(fd),
  rename: (from, to) => renameSync(from, to),
  unlink: (p) => unlinkSync(p),
  read: (p) => readFileSync(p, 'utf8'),
  writeFile: (p, text) => writeFileSync(p, text),
};

/**
 * Appends to `file` and rotates it at `maxBytes`, keeping `keep` older files. A write is
 * never split or dropped: if the rotation fails (someone holds an old file open), the log
 * keeps growing and the rotation is tried again after a tenth of the limit more.
 */
export class RotatingLog {
  constructor(file, { maxBytes = LOG_LIMITS.maxBytes, keep = LOG_LIMITS.keep, fs = nodeFs } = {}) {
    this.file = file;
    this.maxBytes = maxBytes;
    this.keep = keep;
    this.fs = fs;
    this.size = fs.size(file);
    this.retryAt = 0;
    this.fd = fs.openAppend(file);
  }

  write(data) {
    const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.length;
    if (this.size > 0 && this.size + bytes > this.maxBytes && this.size >= this.retryAt)
      this.rotate();
    this.fs.write(this.fd, data);
    this.size += bytes;
  }

  rotate() {
    this.fs.close(this.fd);
    try {
      applySteps(rotationSteps(this.file, this.keep), this.fs);
      this.retryAt = 0;
    } catch {
      this.retryAt = this.size + Math.ceil(this.maxBytes / 10);
    }
    this.fd = this.fs.openAppend(this.file);
    this.size = this.fs.size(this.file);
  }

  close() {
    this.fs.close(this.fd);
  }
}

/** The hourly step for a log written by short programs: 'rotated', 'small', 'missing' or 'busy'. */
export function rotateFile(
  file,
  { maxBytes = LOG_LIMITS.maxBytes, keep = LOG_LIMITS.keep, fs = nodeFs } = {},
) {
  if (!fs.exists(file)) return 'missing';
  if (fs.size(file) <= maxBytes) return 'small';
  try {
    applySteps(rotationSteps(file, keep), fs);
    return 'rotated';
  } catch {
    return 'busy';
  }
}

/** The last `maxLines` lines of `text`; a last line without its newline yet is kept as it is. */
export function trimToLastLines(text, maxLines) {
  if (text === '') return { text, removed: 0 };
  const endsWithNewline = text.endsWith('\n');
  const lines = (endsWithNewline ? text.slice(0, -1) : text).split('\n');
  if (lines.length <= maxLines) return { text, removed: 0 };
  return {
    text: lines.slice(-maxLines).join('\n') + (endsWithNewline ? '\n' : ''),
    removed: lines.length - maxLines,
  };
}

/**
 * Replace a .jsonl log with its last `maxLines` lines, in one rename. If the file grew while
 * this ran (the monitor appended), nothing is replaced: the next run tries again.
 * Returns { result: 'trimmed' | 'small' | 'missing' | 'changed' | 'busy', removed }.
 */
export function trimFile(file, { maxLines = LOG_LIMITS.jsonlLines, fs = nodeFs } = {}) {
  if (!fs.exists(file)) return { result: 'missing', removed: 0 };
  const before = fs.size(file);
  const trimmed = trimToLastLines(fs.read(file), maxLines);
  if (trimmed.removed === 0) return { result: 'small', removed: 0 };
  const temporary = `${file}.trimming`;
  const discard = () => {
    try {
      fs.unlink(temporary);
    } catch {
      /* not written */
    }
  };
  try {
    fs.writeFile(temporary, trimmed.text);
    if (fs.size(file) !== before) {
      discard();
      return { result: 'changed', removed: 0 };
    }
    fs.rename(temporary, file);
  } catch {
    discard();
    return { result: 'busy', removed: 0 };
  }
  return { result: 'trimmed', removed: trimmed.removed };
}
