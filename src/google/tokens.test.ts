import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AxiError } from "axi-sdk-js";
import { getValidAccessToken, refreshAccessToken, type StoredTokens } from "./tokens.js";

const ACCOUNT = "user@example.com";
const POSIX = process.platform !== "win32";

let configHome: string;
let prevXdg: string | undefined;

function accountDir(): string {
  return join(configHome, "gws-axi", "accounts", ACCOUNT);
}

function tokensPath(): string {
  return join(accountDir(), "tokens.json");
}

function stored(overrides: Partial<StoredTokens> = {}): StoredTokens {
  return {
    client_id: "client-id.apps.googleusercontent.com",
    access_token: "ya29.old",
    refresh_token: "1//refresh",
    expiry_date: Date.now() - 60_000,
    scope: "openid email",
    token_type: "Bearer",
    obtained_at: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

async function caught(promise: Promise<unknown>): Promise<AxiError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(AxiError);
    return err as AxiError;
  }
  throw new Error("expected a rejection");
}

beforeEach(() => {
  configHome = mkdtempSync(join(tmpdir(), "gws-axi-tokens-"));
  prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configHome;
  mkdirSync(accountDir(), { recursive: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = prevXdg;
  rmSync(configHome, { recursive: true, force: true });
});

describe("reading stored tokens", () => {
  it("says there are no stored tokens when tokens.json is absent", async () => {
    const err = await caught(getValidAccessToken(ACCOUNT));
    expect(err.code).toBe("TOKENS_MISSING");
    expect(err.message).toBe(`No stored tokens for ${ACCOUNT}`);
    expect(err.suggestions.join("\n")).toContain(`gws-axi auth login --account ${ACCOUNT}`);
  });

  it("says the stored sign-in is unreadable when tokens.json is empty", async () => {
    writeFileSync(tokensPath(), "");
    const err = await caught(getValidAccessToken(ACCOUNT));
    expect(err.code).toBe("TOKENS_MISSING");
    expect(err.message).toMatch(/unreadable.*empty or not valid JSON/);
    expect(err.suggestions.join("\n")).toContain(`gws-axi auth login --account ${ACCOUNT}`);
  });

  it("says the stored sign-in is unreadable when tokens.json is corrupt", async () => {
    writeFileSync(tokensPath(), '{"access_token": "ya29.trunc');
    const err = await caught(refreshAccessToken(ACCOUNT));
    expect(err.code).toBe("TOKENS_MISSING");
    expect(err.message).toMatch(/unreadable/);
  });
});

describe("persisting a refreshed token", () => {
  beforeEach(() => {
    writeFileSync(
      join(configHome, "gws-axi", "credentials.json"),
      JSON.stringify({ installed: { client_id: "client-id", client_secret: "secret" } }),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              access_token: "ya29.new",
              expires_in: 3600,
              scope: "openid email",
              token_type: "Bearer",
            }),
            { status: 200 },
          ),
      ),
    );
  });

  it("rewrites tokens.json with the new access token and keeps the refresh token", async () => {
    writeFileSync(tokensPath(), JSON.stringify(stored()));
    const fresh = await getValidAccessToken(ACCOUNT);
    expect(fresh.access_token).toBe("ya29.new");
    const onDisk = JSON.parse(readFileSync(tokensPath(), "utf-8")) as StoredTokens;
    expect(onDisk.access_token).toBe("ya29.new");
    expect(onDisk.refresh_token).toBe("1//refresh");
    expect(readdirSync(accountDir())).toEqual(["tokens.json"]);
  });

  it.skipIf(!POSIX)("leaves tokens.json 0600, even if it was looser before", async () => {
    writeFileSync(tokensPath(), JSON.stringify(stored()));
    chmodSync(tokensPath(), 0o644);
    await refreshAccessToken(ACCOUNT);
    expect(statSync(tokensPath()).mode & 0o777).toBe(0o600);
  });
});
