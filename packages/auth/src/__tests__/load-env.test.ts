import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  credentialSetupHint,
  encodeKeychainBlob,
  findUnquotedHashKeys,
  loadDpapi,
  loadEnv,
  loadEnvVar,
  readLegacyEnvFile,
  readDpapiRecord,
  updateDpapiRecord,
  type DpapiExec,
} from "../load-env.js";

const TEST_VARS = ["RAVEN_TEST_VAR", "RAVEN_TEST_OTHER"];

/** One output line of the PowerShell decrypt call: NAME=<base64 of the UTF-8 value>. */
const dpapiLine = (name: string, value: string) => `${name}=${Buffer.from(value, "utf-8").toString("base64")}\r\n`;
let tmpDir: string | undefined;

/** A scratch home directory, optionally holding `.raven/<name>` files. */
function scratchHome(files: Record<string, string> = {}): string {
  tmpDir = mkdtempSync(join(tmpdir(), "raven-env-test-"));
  mkdirSync(join(tmpDir, ".raven"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(tmpDir, ".raven", name), content, "utf-8");
  }
  return tmpDir;
}

beforeEach(() => {
  for (const name of TEST_VARS) delete process.env[name];
});

afterEach(() => {
  if (tmpDir) {
    rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  }
  for (const name of TEST_VARS) delete process.env[name];
});

describe("loadEnvVar", () => {
  it("returns the process.env value", () => {
    process.env["RAVEN_TEST_VAR"] = "from-env";
    expect(loadEnvVar("RAVEN_TEST_VAR")).toBe("from-env");
  });

  it("returns undefined when the variable is unset", () => {
    expect(loadEnvVar("RAVEN_TEST_VAR")).toBeUndefined();
  });

  it("returns undefined for an explicitly empty value", () => {
    process.env["RAVEN_TEST_VAR"] = "";
    expect(loadEnvVar("RAVEN_TEST_VAR")).toBeUndefined();
  });
});

describe("complete DPAPI reads", () => {
  it.each(["unexpected-name", " LOWERCASE", "LOWERCASE ", "lowercase"])(
    "refuses to rewrite a record with an invalid setting name %s", (key) => {
      const path = join(scratchHome({ ".env.dpapi": "{}" }), ".raven", ".env.dpapi");
      const exec = vi.fn().mockReturnValue(dpapiLine("RAVEN_TEST_VAR", "kept") + dpapiLine(key, "synthetic"));
      expect(() => readDpapiRecord(exec, path)).toThrow("DPAPI credential store");
    },
  );
});

describe("DPAPI record transactions", () => {
  it("holds one lock during the reread, merge and encrypted write", () => {
    const path = join(scratchHome({ ".env.dpapi": "{}" }), ".raven", ".env.dpapi");
    const exec = vi.fn<DpapiExec>((_command, _args, options) => {
      expect(existsSync(`${path}.lock`)).toBe(true);
      return options.input ? "" : dpapiLine("RAVEN_TEST_VAR", "current");
    });
    updateDpapiRecord((current) => {
      expect(existsSync(`${path}.lock`)).toBe(true);
      return { ...current, RAVEN_TEST_OTHER: "updated" };
    }, exec, path);
    const writes = exec.mock.calls.filter(([, , options]) => options.input !== undefined);
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0]![2].input!)).toEqual({
      RAVEN_TEST_VAR: "current", RAVEN_TEST_OTHER: "updated",
    });
    expect(existsSync(`${path}.lock`)).toBe(false);
  });

  it("does not write an unreadable record and releases its transaction lock", () => {
    const path = join(scratchHome({ ".env.dpapi": "{}" }), ".raven", ".env.dpapi");
    const exec = vi.fn<DpapiExec>(() => { throw new Error("unreadable store"); });
    expect(() => updateDpapiRecord((current) => ({ ...current, RAVEN_TEST_VAR: "new" }), exec, path))
      .toThrow("DPAPI credential store");
    expect(exec).toHaveBeenCalledTimes(1);
    expect(readFileSync(path, "utf8")).toBe("{}");
    expect(existsSync(`${path}.lock`)).toBe(false);
  });
});

describe("loadEnv", () => {
  const noStore = () => {
    throw new Error("The specified item could not be found in the keychain.");
  };

  it("does not read ~/.raven/.env, and says how to import it", () => {
    const home = scratchHome({ ".env": "RAVEN_TEST_VAR=from-file\n" });
    const warn = vi.fn();

    loadEnv({ platform: "darwin", home, keychainExec: vi.fn(noStore), warn });

    expect(process.env["RAVEN_TEST_VAR"]).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const message = warn.mock.calls[0][0] as string;
    expect(message).toContain(join(home, ".raven", ".env"));
    expect(message).toContain("is no longer read");
    expect(message).toContain("setup-credentials-mac.mjs --import-env");
    expect(message).not.toContain("from-file");
  });

  it("names the Windows import command on Windows", () => {
    const home = scratchHome({ ".env": "RAVEN_TEST_VAR=from-file\n" });
    const warn = vi.fn();

    loadEnv({ platform: "win32", home, dpapiExec: vi.fn(), warn });

    expect(process.env["RAVEN_TEST_VAR"]).toBeUndefined();
    expect(warn.mock.calls[0][0]).toContain("setup-credentials.ps1 -ImportEnv");
  });

  it("points to environment variables where there is no credential store", () => {
    const home = scratchHome({ ".env": "RAVEN_TEST_VAR=from-file\n" });
    const warn = vi.fn();

    loadEnv({ platform: "linux", home, warn });

    expect(process.env["RAVEN_TEST_VAR"]).toBeUndefined();
    expect(warn.mock.calls[0][0]).toContain("environment variables");
  });

  it("is silent when there is no leftover file and no store", () => {
    const warn = vi.fn();
    loadEnv({ platform: "darwin", home: scratchHome(), keychainExec: vi.fn(noStore), warn });
    expect(warn).not.toHaveBeenCalled();
  });

  it("loads the macOS keychain record on darwin", () => {
    const keychainExec = vi.fn().mockReturnValue(encodeKeychainBlob({ RAVEN_TEST_VAR: "from-keychain" }));
    loadEnv({ platform: "darwin", home: scratchHome(), keychainExec, warn: vi.fn() });
    expect(process.env["RAVEN_TEST_VAR"]).toBe("from-keychain");
  });

  it("loads the DPAPI file on win32 and never calls the keychain", () => {
    const home = scratchHome({ ".env.dpapi": "{}" });
    const keychainExec = vi.fn();
    const dpapiExec = vi.fn().mockReturnValue(dpapiLine("RAVEN_TEST_VAR", "from-dpapi"));

    loadEnv({ platform: "win32", home, keychainExec, dpapiExec, warn: vi.fn() });

    expect(process.env["RAVEN_TEST_VAR"]).toBe("from-dpapi");
    expect(keychainExec).not.toHaveBeenCalled();
  });

  it("uses no store on other platforms", () => {
    const keychainExec = vi.fn();
    const dpapiExec = vi.fn();
    loadEnv({ platform: "linux", home: scratchHome({ ".env.dpapi": "{}" }), keychainExec, dpapiExec, warn: vi.fn() });
    expect(keychainExec).not.toHaveBeenCalled();
    expect(dpapiExec).not.toHaveBeenCalled();
  });

  it("lets an explicit environment variable win over the store", () => {
    process.env["RAVEN_TEST_VAR"] = "explicit";
    const keychainExec = vi.fn().mockReturnValue(encodeKeychainBlob({ RAVEN_TEST_VAR: "from-keychain" }));
    loadEnv({ platform: "darwin", home: scratchHome(), keychainExec, warn: vi.fn() });
    expect(process.env["RAVEN_TEST_VAR"]).toBe("explicit");
  });
});

describe("loadDpapi", () => {
  const dpapiFile = () => join(scratchHome({ ".env.dpapi": "{}" }), ".raven", ".env.dpapi");

  it("leaves cleared optional settings unset while preserving explicit empty environment overrides", () => {
    process.env["RAVEN_TEST_OTHER"] = "";
    const exec = vi.fn().mockReturnValue(dpapiLine("RAVEN_TEST_VAR", "") + dpapiLine("RAVEN_TEST_OTHER", "stored"));
    loadDpapi({ path: dpapiFile(), exec, warn: vi.fn() });
    expect(process.env["RAVEN_TEST_VAR"]).toBeUndefined();
    expect(process.env["RAVEN_TEST_OTHER"]).toBe("");
  });

  it("is silent and runs nothing when the file does not exist", () => {
    const exec = vi.fn();
    const warn = vi.fn();
    loadDpapi({ path: join(scratchHome(), ".raven", ".env.dpapi"), exec, warn });
    expect(exec).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("sets unset variables and keeps = signs inside values", () => {
    process.env["RAVEN_TEST_OTHER"] = "explicit";
    const exec = vi.fn().mockReturnValue(dpapiLine("RAVEN_TEST_VAR", "a=b=c") + dpapiLine("RAVEN_TEST_OTHER", "stored"));
    const warn = vi.fn();

    loadDpapi({ path: dpapiFile(), exec, warn });

    expect(process.env["RAVEN_TEST_VAR"]).toBe("a=b=c");
    expect(process.env["RAVEN_TEST_OTHER"]).toBe("explicit");
    expect(warn).not.toHaveBeenCalled();
    expect(exec.mock.calls[0][0]).toBe("powershell.exe");
  });

  it("keeps non-ASCII characters and line breaks in a value", () => {
    const exec = vi.fn().mockReturnValue(dpapiLine("RAVEN_TEST_VAR", "pässwörd-中\nline2"));
    loadDpapi({ path: dpapiFile(), exec, warn: vi.fn() });
    expect(process.env["RAVEN_TEST_VAR"]).toBe("pässwörd-中\nline2");
  });

  it("warns when PowerShell fails instead of skipping silently", () => {
    const exec = vi.fn(() => {
      throw new Error("spawn powershell.exe ENOENT");
    });
    const warn = vi.fn();

    expect(() => loadDpapi({ path: dpapiFile(), exec, warn })).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("could not be read or decrypted");
    expect(warn.mock.calls[0][0]).toContain("-Verify");
  });

  it("names the values that could not be decrypted and still loads the rest", () => {
    const exec = vi.fn().mockReturnValue(dpapiLine("RAVEN_TEST_VAR", "ok") + "!failed=RAVEN_TEST_OTHER\n");
    const warn = vi.fn();

    loadDpapi({ path: dpapiFile(), exec, warn });

    expect(process.env["RAVEN_TEST_VAR"]).toBe("ok");
    expect(process.env["RAVEN_TEST_OTHER"]).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("RAVEN_TEST_OTHER");
    expect(warn.mock.calls[0][0]).toContain("1 stored value(s)");
    expect(warn.mock.calls[0][0]).toContain("could not be decrypted");
  });
});

describe("readLegacyEnvFile", () => {
  it("parses values with dotenv semantics for a one-time import", () => {
    const home = scratchHome({
      ".env": ['A=plain', 'B="pa#s\'w$rd"', "C='x\"y'", "export D = a=b=c", "E=", ""].join("\n"),
    });
    const result = readLegacyEnvFile(join(home, ".raven", ".env"));
    expect(result?.values).toEqual({ A: "plain", B: "pa#s'w$rd", C: 'x"y', D: "a=b=c", E: "" });
    expect(result?.truncatedKeys).toEqual([]);
  });

  it("reports keys whose value an unquoted # cut short", () => {
    const home = scratchHome({ ".env": "PASSWORD=pa#ss\nOK=fine\n" });
    const result = readLegacyEnvFile(join(home, ".raven", ".env"));
    expect(result?.values["PASSWORD"]).toBe("pa");
    expect(result?.truncatedKeys).toEqual(["PASSWORD"]);
  });

  it("returns null when the file does not exist", () => {
    expect(readLegacyEnvFile("/nonexistent/.env")).toBeNull();
  });
});

describe("credentialSetupHint", () => {
  it("names the setup script for the platform", () => {
    const home = scratchHome();
    expect(credentialSetupHint("darwin", home)).toContain("setup-credentials-mac.mjs");
    expect(credentialSetupHint("win32", home)).toContain("setup-credentials.ps1");
  });

  it("falls back to environment variables on Linux", () => {
    expect(credentialSetupHint("linux", scratchHome())).toBe("Set it as an environment variable.");
  });

  it("says nothing about the plain-text file when there is none", () => {
    expect(credentialSetupHint("darwin", scratchHome())).not.toContain("no longer read");
  });

  it("names a leftover plain-text file on macOS and tells the model to ask the user", () => {
    const home = scratchHome({ ".env": "RAVEN_TEST_VAR=from-file\n" });
    const hint = credentialSetupHint("darwin", home);
    expect(hint).toContain(join(home, ".raven", ".env"));
    expect(hint).toContain("no longer read");
    expect(hint).toContain("Ask the user to run");
    expect(hint).toContain("--import-env");
    expect(hint).toContain("do not run it for them");
    expect(hint).not.toContain("from-file");
  });

  it("names a leftover plain-text file on Linux without offering an import", () => {
    const hint = credentialSetupHint("linux", scratchHome({ ".env": "RAVEN_TEST_VAR=x\n" }));
    expect(hint).toContain("no longer read");
    expect(hint).not.toContain("--import-env");
  });

  it("names a leftover plain-text file on Windows with the PowerShell import command", () => {
    const home = scratchHome({ ".env": "RAVEN_TEST_VAR=from-file\n" });
    const hint = credentialSetupHint("win32", home);
    expect(hint).toContain("no longer read");
    expect(hint).toContain("Ask the user to run");
    expect(hint).toContain("setup-credentials.ps1 -ImportEnv");
    expect(hint).toContain("do not run it for them");
    expect(hint).not.toContain("from-file");
  });
});

describe("findUnquotedHashKeys", () => {
  it("flags an unquoted value with a # glued to text (silent truncation)", () => {
    expect(findUnquotedHashKeys("PASSWORD=pa#ss\n")).toEqual(["PASSWORD"]);
  });

  it("does not flag a double-quoted value containing #", () => {
    expect(findUnquotedHashKeys('PASSWORD="pa#ss"\n')).toEqual([]);
  });

  it("does not flag a single-quoted value containing #", () => {
    expect(findUnquotedHashKeys("PASSWORD='pa#ss'\n")).toEqual([]);
  });

  it("does not flag an intentional inline comment separated by a space", () => {
    expect(findUnquotedHashKeys("PASSWORD=hunter2 # prod creds\n")).toEqual([]);
  });

  it("does not flag full-line comments or blank lines", () => {
    expect(findUnquotedHashKeys("# a comment\n\nKEY=value\n")).toEqual([]);
  });

  it("flags a value whose leading quote is never closed", () => {
    // dotenv parses PASSWORD="pa#ss as the unquoted value '"pa' — truncated
    // and keeping the literal quote — so it must be warned about.
    expect(findUnquotedHashKeys('PASSWORD="pa#ss\n')).toEqual(["PASSWORD"]);
    expect(findUnquotedHashKeys("PASSWORD='pa#ss\n")).toEqual(["PASSWORD"]);
  });

  it("does not flag a closed quoted value followed by an inline comment", () => {
    expect(findUnquotedHashKeys('PASSWORD="ok" # comment\n')).toEqual([]);
  });

  it("does not flag an empty value followed by a comment", () => {
    // dotenv parses this as PASSWORD="" — the '#' is separated by whitespace.
    expect(findUnquotedHashKeys("PASSWORD= # not configured\n")).toEqual([]);
  });

  it("does not flag a multiline quoted value containing #", () => {
    expect(findUnquotedHashKeys('TOKEN="part#one\npart-two"\n')).toEqual([]);
  });

  it("skips a multiline value's continuation lines but scans what follows", () => {
    const content = 'TOKEN="line#1\nmid=x#y\nend"\nAFTER=ok#bad\n';
    // mid=x#y is inside TOKEN's quoted value; AFTER really is truncated.
    expect(findUnquotedHashKeys(content)).toEqual(["AFTER"]);
  });

  it("still flags an unclosed quote even when a later key is quoted", () => {
    // dotenv truncates A to '"pa' here — the quote does not span into B.
    expect(findUnquotedHashKeys('A="pa#ss\nB="ok"\n')).toEqual(["A"]);
  });

  it("flags each affected key once across a multi-line file", () => {
    const content = [
      "A=ok",
      "B=bad#value",
      'C="fine#quoted"',
      "D=also#bad",
    ].join("\n");
    expect(findUnquotedHashKeys(content)).toEqual(["B", "D"]);
  });
});
