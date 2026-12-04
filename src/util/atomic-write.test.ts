import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic-write.js";

const POSIX = process.platform !== "win32";
const ORIGINAL = '{\n  "refresh_token": "1//original"\n}\n';

let dir: string;
let target: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gws-axi-atomic-"));
  target = join(dir, "tokens.json");
});

afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

function enospc(): never {
  throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
}

/** The original bytes are still there and nothing else is in the directory. */
function expectUntouched(): void {
  expect(readFileSync(target, "utf-8")).toBe(ORIGINAL);
  expect(readdirSync(dir)).toEqual(["tokens.json"]);
}

describe("writeFileAtomic", () => {
  it("replaces the content and leaves no temp file", () => {
    writeFileSync(target, ORIGINAL);
    writeFileAtomic(target, '{"refresh_token":"1//new"}\n');
    expect(readFileSync(target, "utf-8")).toBe('{"refresh_token":"1//new"}\n');
    expect(readdirSync(dir)).toEqual(["tokens.json"]);
  });

  it("creates the file when it does not exist yet", () => {
    writeFileAtomic(target, Buffer.from("{}\n"));
    expect(readFileSync(target, "utf-8")).toBe("{}\n");
    expect(readdirSync(dir)).toEqual(["tokens.json"]);
  });

  it("keeps the original intact when the disk fills mid-write", () => {
    writeFileSync(target, ORIGINAL);
    let calls = 0;
    expect(() =>
      writeFileAtomic(target, "x".repeat(4096), {
        fs: {
          // First chunk lands, the second fails — a partial temp file exists.
          writeSync: (fd, buf, off, len) => {
            calls++;
            if (calls > 1) enospc();
            return writeSyncHalf(fd, buf, off, len);
          },
        },
      }),
    ).toThrow(/ENOSPC/);
    expect(calls).toBe(2);
    expectUntouched();
  });

  it("keeps the original intact when fsync fails", () => {
    writeFileSync(target, ORIGINAL);
    expect(() => writeFileAtomic(target, "{}\n", { fs: { fsyncSync: () => enospc() } })).toThrow(
      /ENOSPC/,
    );
    expectUntouched();
  });

  it("keeps the original intact when the rename fails", () => {
    writeFileSync(target, ORIGINAL);
    expect(() =>
      writeFileAtomic(target, "{}\n", {
        fs: {
          renameSync: () => {
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          },
        },
      }),
    ).toThrow(/EXDEV/);
    expectUntouched();
  });

  it.skipIf(!POSIX || process.getuid?.() === 0)(
    "keeps the original intact when the directory is not writable",
    () => {
      writeFileSync(target, ORIGINAL);
      chmodSync(dir, 0o500);
      expect(() => writeFileAtomic(target, "{}\n")).toThrow(/EACCES/);
      chmodSync(dir, 0o700);
      expectUntouched();
    },
  );

  it.skipIf(!POSIX)("creates token files 0600, even over a looser existing file", () => {
    writeFileSync(target, ORIGINAL, { mode: 0o644 });
    chmodSync(target, 0o644);
    writeFileAtomic(target, "{}\n", { mode: 0o600 });
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!POSIX)("defaults to the umask-governed mode, like writeFileSync", () => {
    const plain = join(dir, "plain.json");
    writeFileSync(plain, "{}\n");
    writeFileAtomic(target, "{}\n");
    expect(statSync(target).mode & 0o777).toBe(statSync(plain).mode & 0o777);
  });
});

/** Write at most half of what was asked, to force a second write call. */
function writeSyncHalf(fd: number, buf: Buffer, off: number, len: number): number {
  return writeSync(fd, buf, off, Math.max(1, Math.floor(len / 2)));
}
