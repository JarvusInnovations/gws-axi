import { closeSync, fsyncSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";

/**
 * The file-system calls the atomic writer makes. A test passes a partial
 * override to simulate a failure at one step; production code never does.
 */
export interface AtomicWriteFs {
  openSync: typeof openSync;
  writeSync: (fd: number, buffer: Buffer, offset: number, length: number) => number;
  fsyncSync: typeof fsyncSync;
  closeSync: typeof closeSync;
  renameSync: typeof renameSync;
  unlinkSync: typeof unlinkSync;
}

const NODE_FS: AtomicWriteFs = {
  openSync,
  writeSync: (fd, buffer, offset, length) => writeSync(fd, buffer, offset, length),
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
};

export interface AtomicWriteOptions {
  /**
   * Mode for the new file. Defaults to `0o666` (less the umask), the same as
   * a plain `writeFileSync`. Secret files pass `0o600`. Because the file is
   * always newly created, the mode applies on every write, not only the first.
   */
  mode?: number;
  /** Test seam: replace individual file-system calls. */
  fs?: Partial<AtomicWriteFs>;
}

/**
 * Replace `path` with `data` so that a reader (or a crash, or a full disk)
 * sees either the old file or the new one, never a truncated mix.
 *
 * Writes a temporary file in the same directory (same file system, so the
 * rename is atomic), flushes it to disk, then renames it over the target.
 * The target is never opened for writing, so it is never truncated. On any
 * failure the temporary file is removed and the error is rethrown with the
 * previous file untouched.
 *
 * Two processes writing the same file at once each rename a complete file;
 * the last rename wins.
 */
export function writeFileAtomic(
  path: string,
  data: string | Buffer,
  options: AtomicWriteOptions = {},
): void {
  const fs: AtomicWriteFs = { ...NODE_FS, ...options.fs };
  const dir = dirname(path);
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const bytes = typeof data === "string" ? Buffer.from(data, "utf-8") : data;

  let fd: number | undefined;
  try {
    // `wx`: fail rather than follow anything already sitting at this name.
    fd = fs.openSync(tmp, "wx", options.mode ?? 0o666);
    let offset = 0;
    while (offset < bytes.length) {
      offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, path);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // already failing; the original error is the one to report
      }
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      // never created, or already gone
    }
    throw err;
  }

  syncDirectory(dir);
}

/**
 * Flush the directory entry so the rename itself survives a power loss.
 * Best effort: some platforms (Windows) cannot open a directory this way.
 */
function syncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // unsupported here; the rename has already happened
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}
