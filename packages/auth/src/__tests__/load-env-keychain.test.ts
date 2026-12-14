import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  encodeKeychainBlob,
  decodeKeychainBlob,
  loadKeychain,
  readKeychainRecord,
  writeKeychainRecord,
  updateKeychainRecord,
  clearKeychainRecord,
  setKeychainEntry,
  deleteKeychainEntry,
  KeychainReadError,
} from "../load-env.js";

const TEST_KEYS = ["RAVEN_TEST_KC_A", "RAVEN_TEST_KC_B", "RAVEN_KEYCHAIN_SERVICE"];
const testHome = vi.hoisted(() => ({ path: "" }));

vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  homedir: () => testHome.path,
}));

beforeEach(() => {
  testHome.path = mkdtempSync(join(tmpdir(), "raven-keychain-lock-"));
});

afterEach(() => {
  rmSync(testHome.path, { recursive: true, force: true });
});

describe("keychain blob codec", () => {
  it("round-trips a record through base64 JSON", () => {
    const record = { ATLASSIAN_BASE_URL: "https://x", ATLASSIAN_PASSWORD: "p=w:d\n!" };
    expect(decodeKeychainBlob(encodeKeychainBlob(record))).toEqual(record);
  });

  it("drops non-string values when decoding", () => {
    const b64 = Buffer.from(JSON.stringify({ A: "ok", B: 42, C: null })).toString("base64");
    expect(decodeKeychainBlob(b64)).toEqual({ A: "ok" });
  });

  it("throws on a malformed blob", () => {
    expect(() => decodeKeychainBlob("not-valid-base64-json")).toThrow();
  });
});

describe("loadKeychain", () => {
  const saved: Record<string, string | undefined> = {};

  it("leaves cleared optional settings unset while preserving explicit empty environment overrides", () => {
    process.env["RAVEN_TEST_KC_B"] = "";
    const exec = vi.fn().mockReturnValue(encodeKeychainBlob({ RAVEN_TEST_KC_A: "", RAVEN_TEST_KC_B: "stored" }));
    loadKeychain(exec);
    expect(process.env["RAVEN_TEST_KC_A"]).toBeUndefined();
    expect(process.env["RAVEN_TEST_KC_B"]).toBe("");
    expect(readKeychainRecord(exec)).toEqual({ RAVEN_TEST_KC_A: "", RAVEN_TEST_KC_B: "stored" });
  });

  beforeEach(() => {
    for (const k of TEST_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of TEST_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("queries the login keychain via /usr/bin/security and sets unset vars", () => {
    const blob = encodeKeychainBlob({ RAVEN_TEST_KC_A: "secret-a" });
    const exec = vi.fn().mockReturnValue(`${blob}\n`);

    loadKeychain(exec);

    const [cmd, args] = exec.mock.calls[0];
    expect(cmd).toBe("/usr/bin/security");
    expect(args).toEqual(["find-generic-password", "-s", "raven", "-a", "credentials", "-w"]);
    expect(process.env["RAVEN_TEST_KC_A"]).toBe("secret-a");
  });

  it("never overwrites variables that are already set", () => {
    process.env["RAVEN_TEST_KC_A"] = "explicit-wins";
    const exec = vi
      .fn()
      .mockReturnValue(encodeKeychainBlob({ RAVEN_TEST_KC_A: "from-keychain", RAVEN_TEST_KC_B: "b" }));

    loadKeychain(exec);

    expect(process.env["RAVEN_TEST_KC_A"]).toBe("explicit-wins");
    expect(process.env["RAVEN_TEST_KC_B"]).toBe("b");
  });

  it("honours the RAVEN_KEYCHAIN_SERVICE override", () => {
    process.env["RAVEN_KEYCHAIN_SERVICE"] = "raven-test";
    const exec = vi.fn().mockReturnValue(encodeKeychainBlob({}));

    loadKeychain(exec);

    const [, args] = exec.mock.calls[0];
    expect(args).toContain("raven-test");
    expect(args).not.toContain("raven");
  });

  it("silently no-ops when the keychain item does not exist", () => {
    const exec = vi.fn(() => {
      throw new Error("The specified item could not be found in the keychain.");
    });

    const warn = vi.fn();
    expect(() => loadKeychain(exec, warn)).not.toThrow();
    expect(process.env["RAVEN_TEST_KC_A"]).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns, without throwing or echoing stored data, on a corrupt blob", () => {
    // Valid base64 of text that is not JSON: a JSON syntax error would quote it.
    const stored = Buffer.from("hunter2-not-json").toString("base64");
    const exec = vi.fn().mockReturnValue(stored);
    const warn = vi.fn();

    expect(() => loadKeychain(exec, warn)).not.toThrow();
    expect(process.env["RAVEN_TEST_KC_A"]).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0][0] as string;
    expect(message).toContain("were not loaded from the macOS login keychain");
    expect(message).toContain("--verify");
    expect(message).not.toContain("hunter2");
  });

  it("warns when the keychain is locked or access is denied", () => {
    const exec = vi.fn(() => {
      throw Object.assign(new Error("User interaction is not allowed."), { status: 36 });
    });
    const warn = vi.fn();

    expect(() => loadKeychain(exec, warn)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("User interaction is not allowed.");
  });

  it("skips keys that don't match KEYCHAIN_KEY_PATTERN", () => {
    const exec = vi
      .fn()
      .mockReturnValue(encodeKeychainBlob({ "bad-key": "x", RAVEN_TEST_KC_A: "ok" }));

    loadKeychain(exec);

    expect(process.env["RAVEN_TEST_KC_A"]).toBe("ok");
    expect(process.env["bad-key"]).toBeUndefined();
    delete process.env["bad-key"];
  });
});

describe("readKeychainRecord", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of TEST_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of TEST_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("decodes the stored blob", () => {
    const exec = vi.fn().mockReturnValue(encodeKeychainBlob({ A: "1", B: "2" }) + "\n");
    expect(readKeychainRecord(exec)).toEqual({ A: "1", B: "2" });
    const [cmd, args] = exec.mock.calls[0];
    expect(cmd).toBe("/usr/bin/security");
    expect(args).toEqual(["find-generic-password", "-s", "raven", "-a", "credentials", "-w"]);
  });

  it("returns null when the item is missing", () => {
    const exec = vi.fn(() => {
      throw new Error("The specified item could not be found in the keychain.");
    });
    expect(readKeychainRecord(exec)).toBeNull();
  });

  it("throws KeychainReadError on a corrupt blob", () => {
    const exec = vi.fn().mockReturnValue("garbage!!");
    expect(() => readKeychainRecord(exec)).toThrow(KeychainReadError);
  });

  it("throws KeychainReadError on a non-not-found failure (status 1)", () => {
    const exec = vi.fn(() => {
      const err = new Error("User interaction is not allowed.");
      Object.assign(err, { status: 1 });
      throw err;
    });
    expect(() => readKeychainRecord(exec)).toThrow(KeychainReadError);
  });
});

describe("writeKeychainRecord", () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of TEST_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of TEST_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("writes via `security -i` with the blob on stdin, never in argv", () => {
    const exec = vi.fn().mockReturnValue("");
    writeKeychainRecord({ A: "1" }, exec);
    const writes = exec.mock.calls.filter(([, a]) => a[0] === "-i");
    expect(writes).toHaveLength(1);
    const [cmd, args, opts] = writes[0];
    expect(cmd).toBe("/usr/bin/security");
    expect(args).toEqual(["-i"]);
    const line = (opts as { input: string }).input;
    expect(line).toMatch(/^add-generic-password -U -s raven -a credentials -w \S+\n$/);
    const blob = line.trim().split(" ").pop()!;
    expect(decodeKeychainBlob(blob)).toEqual({ A: "1" });
    expect(args.join(" ")).not.toContain(blob);
  });

  it("honours RAVEN_KEYCHAIN_SERVICE", () => {
    process.env["RAVEN_KEYCHAIN_SERVICE"] = "raven-test";
    const exec = vi.fn().mockReturnValue("");
    writeKeychainRecord({}, exec);
    const [, , opts] = exec.mock.calls.find(([, a]) => a[0] === "-i")!;
    expect((opts as { input: string }).input).toContain("-s raven-test -a credentials");
  });

  it("propagates a failure from security", () => {
    const exec = vi.fn(() => {
      throw new Error("User interaction is not allowed.");
    });
    expect(() => writeKeychainRecord({ A: "1" }, exec)).toThrow(/User interaction/);
  });

  it("rejects a record beyond the chunk limit without writing anything", () => {
    const exec = vi.fn().mockReturnValue("");
    expect(() => writeKeychainRecord({ BIG: "x".repeat(60_000) }, exec)).toThrow(/too large/);
    expect(exec.mock.calls.filter(([, a]) => a[0] === "-i")).toHaveLength(0);
  });
});

/** A fake `security` that keeps one blob in memory across find/add calls. */
function fakeSecurity(initial: Record<string, string> | null) {
  let stored = initial ? encodeKeychainBlob(initial) : null;
  const exec = vi.fn((_cmd: string, args: string[], opts: { input?: string }) => {
    if (args[0] === "find-generic-password") {
      if (stored === null) throw new Error("The specified item could not be found in the keychain.");
      return stored + "\n";
    }
    if (args[0] === "-i") {
      stored = opts.input!.trim().split(" ").pop()!;
      return "";
    }
    throw new Error(`unexpected args ${args.join(" ")}`);
  });
  return { exec, current: () => (stored === null ? null : decodeKeychainBlob(stored)) };
}

describe("setKeychainEntry", () => {
  it("adds a key to an existing record, preserving the others", () => {
    const kc = fakeSecurity({ ATLASSIAN_PASSWORD: "p" });
    setKeychainEntry("RAVEN_DB_PASSWORD_CWM_DEV", "s3cret", kc.exec);
    expect(kc.current()).toEqual({ ATLASSIAN_PASSWORD: "p", RAVEN_DB_PASSWORD_CWM_DEV: "s3cret" });
  });

  it("creates the record when the keychain item does not exist yet", () => {
    const kc = fakeSecurity(null);
    setKeychainEntry("RAVEN_DB_PASSWORD_X", "v", kc.exec);
    expect(kc.current()).toEqual({ RAVEN_DB_PASSWORD_X: "v" });
  });

  it("overwrites an existing value", () => {
    const kc = fakeSecurity({ K: "old" });
    setKeychainEntry("K", "new", kc.exec);
    expect(kc.current()).toEqual({ K: "new" });
  });

  it("rejects an invalid key or empty value without touching the keychain", () => {
    const kc = fakeSecurity({ K: "v" });
    expect(() => setKeychainEntry("bad-key", "v", kc.exec)).toThrow(/key/i);
    expect(() => setKeychainEntry("K", "", kc.exec)).toThrow(/value/i);
    expect(kc.exec).not.toHaveBeenCalled();
  });

  it("propagates a read failure without calling `-i`", () => {
    const exec = vi.fn((_cmd: string, _args: string[], _opts: unknown) => {
      const err = new Error("User interaction is not allowed.");
      Object.assign(err, { status: 1 });
      throw err;
    });
    expect(() => setKeychainEntry("K", "v", exec)).toThrow(KeychainReadError);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]![1]).toEqual(
      expect.arrayContaining(["find-generic-password"]),
    );
  });
});

describe("deleteKeychainEntry", () => {
  it("removes the key and returns true", () => {
    const kc = fakeSecurity({ A: "1", B: "2" });
    expect(deleteKeychainEntry("A", kc.exec)).toBe(true);
    expect(kc.current()).toEqual({ B: "2" });
  });

  it("returns false and writes nothing when the key is absent", () => {
    const kc = fakeSecurity({ B: "2" });
    expect(deleteKeychainEntry("A", kc.exec)).toBe(false);
    expect(kc.exec.mock.calls.filter((c) => c[1][0] === "-i")).toHaveLength(0);
  });

  it("returns false when there is no keychain item at all", () => {
    const kc = fakeSecurity(null);
    expect(deleteKeychainEntry("A", kc.exec)).toBe(false);
  });

  it("propagates a read failure without calling `-i`", () => {
    const exec = vi.fn((_cmd: string, _args: string[], _opts: unknown) => {
      const err = new Error("User interaction is not allowed.");
      Object.assign(err, { status: 1 });
      throw err;
    });
    expect(() => deleteKeychainEntry("A", exec)).toThrow(KeychainReadError);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]![1]).toEqual(
      expect.arrayContaining(["find-generic-password"]),
    );
  });
});

describe("keychainService validation", () => {
  const original = process.env["RAVEN_KEYCHAIN_SERVICE"];

  afterEach(() => {
    if (original === undefined) delete process.env["RAVEN_KEYCHAIN_SERVICE"];
    else process.env["RAVEN_KEYCHAIN_SERVICE"] = original;
  });

  it("rejects a service name with whitespace before touching exec, but loadKeychain stays silent", () => {
    process.env["RAVEN_KEYCHAIN_SERVICE"] = "raven test";
    const exec = vi.fn();

    expect(() => readKeychainRecord(exec)).toThrow(/RAVEN_KEYCHAIN_SERVICE/);
    expect(() => writeKeychainRecord({ A: "1" }, exec)).toThrow(/RAVEN_KEYCHAIN_SERVICE/);
    expect(exec).not.toHaveBeenCalled();
    const warn = vi.fn();
    expect(() => loadKeychain(exec, warn)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

/** A fake `security` keeping every account's value in memory, like a keychain. */
function fakeKeychain() {
  const items = new Map<string, string>();
  const account = (args: string[]) => args[args.indexOf("-a") + 1]!;
  const exec = vi.fn((_cmd: string, args: string[], opts: { input?: string }) => {
    if (args[0] === "find-generic-password") {
      const value = items.get(account(args));
      if (value === undefined) throw new Error("The specified item could not be found in the keychain.");
      return value + "\n";
    }
    if (args[0] === "-i") {
      const line = opts.input!;
      expect(Buffer.byteLength(line, "utf-8")).toBeLessThanOrEqual(4095);
      const parts = line.trim().split(" ");
      items.set(parts[parts.indexOf("-a") + 1]!, parts[parts.indexOf("-w") + 1] ?? "");
      return "";
    }
    if (args[0] === "delete-generic-password") {
      if (!items.delete(account(args))) throw new Error("The specified item could not be found in the keychain.");
      return "";
    }
    throw new Error(`unexpected args ${args.join(" ")}`);
  });
  return { exec, items };
}

describe("records larger than one keychain item", () => {
  const big = () => ({
    ATLASSIAN_PASSWORD: "p".repeat(40),
    JARVIS_TOKEN: "j".repeat(3000),
    SPO_FEDAUTH: "f".repeat(4000),
  });

  it.each(["write", "clear", "update"])("waits for another process before a chunked %s", async (operation) => {
    const { exec } = fakeKeychain();
    writeKeychainRecord(big(), exec);
    const lock = join(testHome.path, ".raven", "raven.keychain.lock");
    const released = join(testHome.path, "released");
    mkdirSync(join(testHome.path, ".raven"), { recursive: true });
    const child = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      const [lock, released] = process.argv.slice(1);
      const fd = fs.openSync(lock, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      process.stdout.write("held\\n");
      setTimeout(() => {
        fs.writeFileSync(released, "");
        fs.unlinkSync(lock);
      }, 250);
    `, lock, released], { stdio: ["ignore", "pipe", "pipe"], timeout: 5000 });
    const exited = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Lock holder failed.")));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout!.once("data", () => resolve());
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Lock holder exited before signaling.")));
      });
      const guarded = vi.fn((cmd: string, args: string[], opts: { input?: string }) => {
        expect(existsSync(released)).toBe(true);
        return exec(cmd, args, opts);
      });
      if (operation === "write") {
        writeKeychainRecord({ ...big(), EXTRA: "new" }, guarded);
        expect(readKeychainRecord(exec)).toEqual({ ...big(), EXTRA: "new" });
      } else if (operation === "update") {
        updateKeychainRecord((current) => {
          expect(existsSync(lock)).toBe(true);
          return { ...current, EXTRA: "new" };
        }, guarded);
        expect(readKeychainRecord(exec)).toEqual({ ...big(), EXTRA: "new" });
      } else {
        expect(clearKeychainRecord(guarded)).toBe(true);
        expect(readKeychainRecord(exec)).toBeNull();
      }
    } finally {
      await exited;
    }
    expect(existsSync(lock)).toBe(false);
  });

  it("preserves the record and releases the transaction lock on a rejected update", () => {
    const { exec } = fakeKeychain();
    writeKeychainRecord(big(), exec);
    exec.mockClear();
    expect(() => updateKeychainRecord(() => { throw new Error("conflicting edit"); }, exec))
      .toThrow("conflicting edit");
    expect(exec.mock.calls.filter(([, args]) => args[0] === "-i")).toHaveLength(0);
    expect(readKeychainRecord(exec)).toEqual(big());
    expect(existsSync(join(testHome.path, ".raven", "raven.keychain.lock"))).toBe(false);
  });

  it("round-trips a record that does not fit in one `security -i` command", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord(big(), exec);

    expect(items.get("credentials")).toMatch(/^raven-chunked:1:[a-f0-9]{8}:\d+$/);
    expect(items.size).toBeGreaterThan(3);
    const generation = /^raven-chunked:1:([a-f0-9]{8}):/.exec(items.get("credentials")!)![1];
    expect(items.get("credentials.generations")).toBe(`raven-generations:1:${generation}`);
    expect(readKeychainRecord(exec)).toEqual(big());
  });

  it("keeps a small record as one item in the original format", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord({ A: "1" }, exec);

    expect([...items.keys()]).toEqual(["credentials"]);
    expect(decodeKeychainBlob(items.get("credentials")!)).toEqual({ A: "1" });
  });

  it("removes the pieces of the record it replaces", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord(big(), exec);
    const firstGeneration = [...items.keys()].filter((k) => /^credentials\.[a-f0-9]{8}\.\d+$/.test(k));
    expect(firstGeneration.length).toBeGreaterThan(1);

    writeKeychainRecord({ ...big(), EXTRA: "x" }, exec);
    for (const key of firstGeneration) expect(items.has(key)).toBe(false);
    expect(readKeychainRecord(exec)).toEqual({ ...big(), EXTRA: "x" });

    writeKeychainRecord({ A: "1" }, exec);
    expect([...items.keys()]).toEqual(["credentials"]);
  });

  it("leaves the previous record readable when a piece fails to write", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord({ A: "1" }, exec);
    const real = exec.getMockImplementation()!;
    let writes = 0;
    exec.mockImplementation((cmd, args, opts) => {
      if (args[0] === "-i" && ++writes === 2) throw new Error("User interaction is not allowed.");
      return real(cmd, args, opts);
    });

    expect(() => writeKeychainRecord(big(), exec)).toThrow(/User interaction/);
    exec.mockImplementation(real);
    expect(decodeKeychainBlob(items.get("credentials")!)).toEqual({ A: "1" });
    expect(readKeychainRecord(exec)).toEqual({ A: "1" });
  });

  it("throws KeychainReadError when a piece is missing", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord(big(), exec);
    items.delete([...items.keys()].find((k) => k.endsWith(".1"))!);

    expect(() => readKeychainRecord(exec)).toThrow(KeychainReadError);
  });

  it("removes pieces left behind by an interrupted write on the next write", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord({ A: "1" }, exec);
    const real = exec.getMockImplementation()!;
    let writes = 0;
    // Write 1 is the generation list, 2 and 3 are pieces; the 4th fails.
    exec.mockImplementation((cmd, args, opts) => {
      if (args[0] === "-i" && ++writes === 4) throw new Error("User interaction is not allowed.");
      return real(cmd, args, opts);
    });
    const huge = { ...big(), MORE: "m".repeat(4000) };
    expect(() => writeKeychainRecord(huge, exec)).toThrow(/User interaction/);
    exec.mockImplementation(real);

    const orphans = [...items.keys()].filter((k) => /^credentials\.[a-f0-9]{8}\.\d+$/.test(k));
    expect(orphans.length).toBe(2);
    expect(readKeychainRecord(exec)).toEqual({ A: "1" });

    writeKeychainRecord({ A: "2" }, exec);
    expect([...items.keys()]).toEqual(["credentials"]);
  });

  it("keeps a generation listed when its pieces could not be removed, and retries later", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord(big(), exec);
    const real = exec.getMockImplementation()!;
    exec.mockImplementation((cmd, args, opts) => {
      if (args[0] === "delete-generic-password") throw new Error("User interaction is not allowed.");
      return real(cmd, args, opts);
    });
    writeKeychainRecord({ A: "1" }, exec);
    expect(readKeychainRecord(exec)).toEqual({ A: "1" });
    expect(items.get("credentials.generations")).toMatch(/^raven-generations:1:[a-f0-9]{8}$/);

    exec.mockImplementation(real);
    writeKeychainRecord({ A: "2" }, exec);
    expect([...items.keys()]).toEqual(["credentials"]);
  });

  it("removes later pieces on a retry, after an attempt that stopped part-way", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord(big(), exec);
    const pieces = () => [...items.keys()].filter((k) => /^credentials\.[a-f0-9]{8}\.\d+$/.test(k));
    expect(pieces().length).toBeGreaterThan(1);

    // Piece 1 is removed, piece 2 cannot be: the generation must stay listed.
    const real = exec.getMockImplementation()!;
    exec.mockImplementation((cmd, args, opts) => {
      if (args[0] === "delete-generic-password" && args[args.indexOf("-a") + 1]!.endsWith(".2")) {
        throw new Error("User interaction is not allowed.");
      }
      return real(cmd, args, opts);
    });
    expect(() => clearKeychainRecord(exec)).toThrow(/Could not remove/);
    expect(pieces().some((k) => k.endsWith(".1"))).toBe(false);
    expect(pieces().some((k) => k.endsWith(".2"))).toBe(true);

    // The retry starts at a gap (piece 1 is gone) and must not stop there.
    exec.mockImplementation(real);
    expect(clearKeychainRecord(exec)).toBe(true);
    expect(items.size).toBe(0);
  });

  it("reads the new record when a write replaces the pieces mid-read", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord(big(), exec);
    const real = exec.getMockImplementation()!;
    let interrupted = false;
    exec.mockImplementation((cmd, args, opts) => {
      const account = args[args.indexOf("-a") + 1] ?? "";
      // Just before the reader fetches its first piece, another process
      // stores a new record and removes the pieces the reader was sent to.
      if (!interrupted && args[0] === "find-generic-password" && /\.\d+$/.test(account)) {
        interrupted = true;
        exec.mockImplementation(real);
        writeKeychainRecord({ ...big(), N: "new" }, exec);
      }
      return real(cmd, args, opts);
    });

    expect(readKeychainRecord(exec)).toEqual({ ...big(), N: "new" });
    expect(interrupted).toBe(true);
    expect(items.has("credentials")).toBe(true);
  });

  it("still reports a missing piece as corrupt when the main item did not change", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord(big(), exec);
    const piece = [...items.keys()].find((k) => /^credentials\.[a-f0-9]{8}\.1$/.test(k))!;
    items.delete(piece);
    expect(() => readKeychainRecord(exec)).toThrow(KeychainReadError);
  });

  it("does not clear or write when the generation list exists but cannot be read", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord(big(), exec);
    const before = new Map(items);
    const real = exec.getMockImplementation()!;
    exec.mockImplementation((cmd, args, opts) => {
      if (args[0] === "find-generic-password" && args[args.indexOf("-a") + 1] === "credentials.generations") {
        throw new Error("User interaction is not allowed.");
      }
      return real(cmd, args, opts);
    });

    expect(() => clearKeychainRecord(exec)).toThrow(KeychainReadError);
    expect(() => writeKeychainRecord({ A: "1" }, exec)).toThrow(KeychainReadError);
    expect(items).toEqual(before);
  });

  it("never reuses a generation that may still have pieces", () => {
    const { exec, items } = fakeKeychain();
    writeKeychainRecord(big(), exec);
    const first = /^raven-chunked:1:([a-f0-9]{8}):/.exec(items.get("credentials")!)![1]!;
    for (let i = 0; i < 5; i++) {
      writeKeychainRecord({ ...big(), N: String(i) }, exec);
      const now = /^raven-chunked:1:([a-f0-9]{8}):/.exec(items.get("credentials")!)![1]!;
      expect(items.get("credentials.generations")).toBe(`raven-generations:1:${now}`);
      expect(readKeychainRecord(exec)).toEqual({ ...big(), N: String(i) });
    }
    expect([...items.keys()].some((k) => k.startsWith(`credentials.${first}.`))).toBe(false);
  });

  it("clearKeychainRecord removes the record, its pieces and the generation list", () => {
    const { exec, items } = fakeKeychain();
    expect(clearKeychainRecord(exec)).toBe(false);

    writeKeychainRecord(big(), exec);
    expect(clearKeychainRecord(exec)).toBe(true);
    expect(items.size).toBe(0);

    writeKeychainRecord({ A: "1" }, exec);
    expect(clearKeychainRecord(exec)).toBe(true);
    expect(items.size).toBe(0);
  });

  it("supports setKeychainEntry and deleteKeychainEntry across the size boundary", () => {
    const { exec } = fakeKeychain();
    setKeychainEntry("SMALL", "1", exec);
    setKeychainEntry("LARGE", "L".repeat(5000), exec);
    expect(readKeychainRecord(exec)).toEqual({ SMALL: "1", LARGE: "L".repeat(5000) });

    expect(deleteKeychainEntry("LARGE", exec)).toBe(true);
    expect(readKeychainRecord(exec)).toEqual({ SMALL: "1" });
  });
});
