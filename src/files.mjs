import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { YapError } from './protocol.mjs';

function privateMode(stat) {
  return process.platform === 'win32' || (stat.uid === process.getuid() && !(stat.mode & 0o077));
}

export function privateDirectory(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || !privateMode(stat)) {
    throw new YapError('INVALID', 'Expected a private directory owned by this user (mode 0700).');
  }
  return path;
}

// Check the opened file, including when reading a short-lived handoff over HTTPS.
export function readRegular(path, maxBytes, { privateOnly = true, maxAge } = {}) {
  const invalid = () => new YapError('INVALID', 'Expected a regular file with the required size and permissions.');
  if (!lstatSync(path).isFile()) throw invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || (privateOnly && !privateMode(stat))) throw invalid();
    // Date.now() has millisecond precision; a new file may have a fractional mtime.
    const age = Date.now() - Math.trunc(stat.mtimeMs);
    if (maxAge !== undefined && (age < 0 || age >= maxAge)) throw invalid();
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Callers can reserve a destination before issuing or rotating a grant.
export function writeNew(path, produce) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    const save = bytes => {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    };
    produce(save);
  } catch (error) {
    unlinkSync(path);
    throw error;
  } finally {
    closeSync(fd);
  }
}
