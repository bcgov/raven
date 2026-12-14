import { describe, it, expect } from "vitest";
import {
  mask,
  seedDefaults,
  normalizeAnswer,
  applyAnswer,
  validateRecord,
  isSensitiveName,
  mergeEnvFile,
  importOutcome,
  parseArgs,
  hasLineBreak,
  unresolvedKeys,
} from "./setup-credentials-mac.lib.mjs";

describe("mask", () => {
  it("masks short values entirely", () => {
    expect(mask("abcd")).toBe("****");
  });

  it("keeps the first and last two characters of longer values", () => {
    expect(mask("it-works")).toBe("it****ks");
  });
});

describe("seedDefaults", () => {
  const PROMPTED = ["ATLASSIAN_BASE_URL", "ATLASSIAN_PASSWORD"];

  it("imports prompted keys from the .env record when the keychain lacks them", () => {
    const defaults = seedDefaults(PROMPTED, { ATLASSIAN_BASE_URL: "https://env" }, {});
    expect(defaults).toEqual({ ATLASSIAN_BASE_URL: "https://env" });
  });

  it("prefers keychain values over .env values", () => {
    const defaults = seedDefaults(
      PROMPTED,
      { ATLASSIAN_PASSWORD: "from-env" },
      { ATLASSIAN_PASSWORD: "from-keychain" }
    );
    expect(defaults.ATLASSIAN_PASSWORD).toBe("from-keychain");
  });

  it("does not import non-prompted .env keys", () => {
    const defaults = seedDefaults(PROMPTED, { SERVER_UI_PORT: "3777" }, {});
    expect(defaults).toEqual({});
  });

  it("preserves extra keys already stored in the keychain", () => {
    const defaults = seedDefaults(PROMPTED, {}, { IMIS_CSV_PATH: "/x.csv" });
    expect(defaults.IMIS_CSV_PATH).toBe("/x.csv");
  });

  it("imports optional ADO and Jarvis settings and keeps existing overrides", () => {
    const keys = ["ADO_API_VERSION", "JARVIS_BASE_URL"];
    const defaults = seedDefaults(
      keys,
      { ADO_API_VERSION: "5.1", JARVIS_BASE_URL: "https://from-env.example.test" },
      { JARVIS_BASE_URL: "https://from-keychain.example.test" }
    );
    expect(defaults).toEqual({
      ADO_API_VERSION: "5.1",
      JARVIS_BASE_URL: "https://from-keychain.example.test",
    });
    applyAnswer(defaults, "JARVIS_BASE_URL", ":clear");
    expect(defaults).toEqual({ ADO_API_VERSION: "5.1", JARVIS_BASE_URL: "" });
  });
});

describe("normalizeAnswer", () => {
  it("keeps leading and trailing spaces verbatim for sensitive answers", () => {
    expect(normalizeAnswer("  p@ss  ", { sensitive: true })).toBe("  p@ss  ");
  });

  describe("applyAnswer", () => {
    it("keeps a stored value on Enter and erases only the selected key on :clear", () => {
      const record = seedDefaults(["SONAR_SCANNER_BIN"], { SONAR_SCANNER_BIN: "/old" }, { EXTRA: "kept" });
      applyAnswer(record, "SONAR_SCANNER_BIN", "");
      expect(record.SONAR_SCANNER_BIN).toBe("/old");
      applyAnswer(record, "SONAR_SCANNER_BIN", ":clear");
      expect(record).toEqual({ EXTRA: "kept", SONAR_SCANNER_BIN: "" });
    });

    it("can erase a sensitive value and set a new one", () => {
      const record = { ATLASSIAN_PASSWORD: "old" };
      applyAnswer(record, "ATLASSIAN_PASSWORD", ":clear");
      expect(record).toEqual({ ATLASSIAN_PASSWORD: "" });
      applyAnswer(record, "ATLASSIAN_PASSWORD", "new");
      expect(record).toEqual({ ATLASSIAN_PASSWORD: "new" });
    });
  });

  it("strips only a trailing carriage return for sensitive answers", () => {
    expect(normalizeAnswer("x\r", { sensitive: true })).toBe("x");
  });

  it("trims non-sensitive answers", () => {
    expect(normalizeAnswer("  a  ", { sensitive: false })).toBe("a");
  });
});

describe("validateRecord", () => {
  const ATLASSIAN_OK = {
    ATLASSIAN_BASE_URL: "https://example.gov.bc.ca",
    ATLASSIAN_EMAIL: "jane.smith@gov.bc.ca",
    ATLASSIAN_PASSWORD: "secret",
  };

  it("allows Atlassian credentials to be omitted or configured independently", () => {
    expect(validateRecord({})).toEqual([]);
    expect(validateRecord({ ATLASSIAN_BASE_URL: "https://example.gov.bc.ca" })).toEqual([]);
  });

  it("passes with all three ATLASSIAN fields and no GitHub token", () => {
    expect(validateRecord(ATLASSIAN_OK)).toEqual([]);
  });

  it("requires GITHUB_REPOSITORY_ALLOWLIST when GITHUB_TOKEN is set", () => {
    const errors = validateRecord({ ...ATLASSIAN_OK, GITHUB_TOKEN: "ghp_x" });
    expect(errors).toContain(
      "GITHUB_REPOSITORY_ALLOWLIST is required when configuring GITHUB_TOKEN."
    );
  });

  it("rejects a token kept from the keychain paired with a blank allowlist", () => {
    // Simulates: GITHUB_TOKEN survived from `existing` (kept, not re-typed)
    // while GITHUB_REPOSITORY_ALLOWLIST was never set — merged record still
    // has the token but no allowlist.
    const merged = { ...ATLASSIAN_OK, GITHUB_TOKEN: "ghp_kept", GITHUB_REPOSITORY_ALLOWLIST: "" };
    expect(validateRecord(merged)).toContain(
      "GITHUB_REPOSITORY_ALLOWLIST is required when configuring GITHUB_TOKEN."
    );
  });

  it("passes when both GITHUB_TOKEN and GITHUB_REPOSITORY_ALLOWLIST are set", () => {
    const errors = validateRecord({
      ...ATLASSIAN_OK,
      GITHUB_TOKEN: "ghp_x",
      GITHUB_REPOSITORY_ALLOWLIST: "bcgov/*",
    });
    expect(errors).toEqual([]);
  });

  it("requires JARVIS_BASE_URL only when JARVIS_TOKEN is configured", () => {
    expect(validateRecord({ JARVIS_BASE_URL: "https://jarvis.example.test" })).toEqual([]);
    expect(validateRecord({ JARVIS_TOKEN: "token", JARVIS_BASE_URL: "https://jarvis.example.test" })).toEqual([]);
    for (const baseUrl of [undefined, "", "   "]) {
      expect(validateRecord({ JARVIS_TOKEN: "token", JARVIS_BASE_URL: baseUrl })).toContain(
        "JARVIS_BASE_URL is required when configuring JARVIS_TOKEN."
      );
    }
  });

  it("requires explicit ADO and Sonar URLs when their tokens are configured", () => {
    for (const baseUrl of [undefined, "", "   "]) {
      expect(validateRecord({ ADO_PAT: "pat", ADO_BASE_URL: baseUrl })).toContain(
        "ADO_BASE_URL is required when configuring ADO_PAT."
      );
      expect(validateRecord({ SONARQUBE_TOKEN: "token", SONARQUBE_URL: baseUrl })).toContain(
        "SONARQUBE_URL is required when configuring SONARQUBE_TOKEN."
      );
    }
    expect(validateRecord({
      ADO_PAT: "pat", ADO_BASE_URL: "https://dev.azure.com",
      SONARQUBE_TOKEN: "token", SONARQUBE_URL: "https://sonarcloud.io",
    })).toEqual([]);
  });
});

describe("isSensitiveName", () => {
  it("hides passwords, tokens, PATs, passphrases and keys", () => {
    for (const name of [
      "ATLASSIAN_PASSWORD",
      "GITHUB_TOKEN",
      "ADO_PAT",
      "SSH_KEY_PASSPHRASE",
      "SMTP_PASSWORD",
      "SPO_FEDAUTH",
      "SOME_API_KEY",
    ]) {
      expect(isSensitiveName(name), name).toBe(true);
    }
  });

  it("echoes ordinary settings", () => {
    for (const name of ["ATLASSIAN_BASE_URL", "RAVEN_SCRUB_PI", "SSH_KEY_PATH", "SSH_KEY_HOSTS", "ADO_API_VERSION"]) {
      expect(isSensitiveName(name), name).toBe(false);
    }
  });
});

describe("mergeEnvFile", () => {
  it("adds settings the record lacks and reports their names", () => {
    const result = mergeEnvFile({ A: "stored" }, { B: "from-file", RATE_LIMIT_SSH_RPS: "2" });
    expect(result.record).toEqual({ A: "stored", B: "from-file", RATE_LIMIT_SSH_RPS: "2" });
    expect(result.imported).toEqual(["B", "RATE_LIMIT_SSH_RPS"]);
  });

  it("keeps the stored value when both have the key", () => {
    const result = mergeEnvFile({ A: "stored" }, { A: "from-file" });
    expect(result.record).toEqual({ A: "stored" });
    expect(result.alreadyStored).toEqual(["A"]);
    expect(result.imported).toEqual([]);
  });

  it("leaves out skipped keys, empty values and invalid names", () => {
    const result = mergeEnvFile({}, { CUT: "pa", EMPTY: "", "bad-name": "x", OK: "1" }, ["CUT"]);
    expect(result.record).toEqual({ OK: "1" });
    expect(result.skipped).toEqual(["CUT"]);
    expect(result.invalid).toEqual(["bad-name"]);
  });

  it("does not modify the record passed in", () => {
    const record = { A: "1" };
    mergeEnvFile(record, { B: "2" });
    expect(record).toEqual({ A: "1" });
  });
});

describe("importOutcome", () => {
  it("allows deleting the file only when every setting was taken from it", () => {
    expect(importOutcome([], [])).toEqual({ complete: true, pending: [], exitCode: 0 });
  });

  it("keeps the file and fails when a value was cut short at a #", () => {
    expect(importOutcome(["SMTP_PASSWORD"], [])).toEqual({
      complete: false,
      pending: ["SMTP_PASSWORD"],
      exitCode: 1,
    });
  });

  it("keeps the file, without failing, when a setting was already stored", () => {
    expect(importOutcome([], ["JENKINS_URL"])).toEqual({
      complete: false,
      pending: ["JENKINS_URL"],
      exitCode: 0,
    });
  });

  it("lists a setting once when it is both cut short and already stored", () => {
    expect(importOutcome(["A_TOKEN"], ["A_TOKEN", "B_URL"]).pending).toEqual(["A_TOKEN", "B_URL"]);
  });
});

describe("parseArgs", () => {
  it("defaults to the interactive setup", () => {
    expect(parseArgs([])).toEqual({ action: "setup" });
  });

  it("recognizes each mode", () => {
    expect(parseArgs(["--verify"])).toEqual({ action: "verify" });
    expect(parseArgs(["--help"])).toEqual({ action: "help" });
    expect(parseArgs(["--clear"])).toEqual({ action: "clear" });
    expect(parseArgs(["--import-env"])).toEqual({ action: "import", path: undefined });
    expect(parseArgs(["--import-env", "/tmp/x.env"])).toEqual({ action: "import", path: "/tmp/x.env" });
    expect(parseArgs(["--set", "RAVEN_SCRUB_PI"])).toEqual({ action: "set", key: "RAVEN_SCRUB_PI" });
    expect(parseArgs(["--unset", "SMTP_PASSWORD"])).toEqual({ action: "unset", key: "SMTP_PASSWORD" });
  });

  it("rejects a value on the command line, so secrets never reach argv", () => {
    expect(() => parseArgs(["--set", "SMTP_PASSWORD=hunter2"])).toThrow(/not a valid setting name/);
    expect(() => parseArgs(["--set", "SMTP_PASSWORD", "hunter2"])).toThrow(/Unrecognized/);
  });

  it("rejects unknown flags instead of starting the prompts", () => {
    expect(() => parseArgs(["--verfy"])).toThrow(/Unrecognized/);
    expect(() => parseArgs(["--set"])).toThrow(/Unrecognized/);
  });
});

describe("values that contain a line break", () => {
  it("detects CR and LF anywhere in a value", () => {
    expect(hasLineBreak("one\ntwo")).toBe(true);
    expect(hasLineBreak("one\rtwo")).toBe(true);
    expect(hasLineBreak("one two")).toBe(false);
  });

  it("are not imported, and are named so the caller can report them", () => {
    const result = mergeEnvFile({}, { MULTI: "line1\nline2", OK: "1" });
    expect(result.record).toEqual({ OK: "1" });
    expect(result.multiline).toEqual(["MULTI"]);
    expect(result.imported).toEqual(["OK"]);
  });

  it("are not offered as prompt defaults", () => {
    expect(seedDefaults(["A", "B"], { A: "x\ny", B: "fine" }, {})).toEqual({ B: "fine" });
  });

  it("are refused as a prompt answer, leaving the stored value", () => {
    const record = { A: "stored" };
    expect(applyAnswer(record, "A", "new\rvalue")).toBe(false);
    expect(record).toEqual({ A: "stored" });
    expect(applyAnswer(record, "A", "new")).toBe(true);
    expect(record).toEqual({ A: "new" });
  });

  it("make an import partial, so the file is not offered for deletion", () => {
    const { multiline } = mergeEnvFile({}, { MULTI: "a\nb" });
    expect(importOutcome(multiline)).toEqual({ complete: false, pending: ["MULTI"], exitCode: 1 });
  });
});

describe("unresolvedKeys", () => {
  it("names file values that are not what ended up stored", () => {
    const file = { SAME: "x", DIFF: "file", MISSING: "m", EMPTY: "", "bad-name": "v" };
    expect(unresolvedKeys(file, { SAME: "x", DIFF: "stored" })).toEqual(["DIFF", "MISSING"]);
  });

  it("leaves out settings the user answered at a prompt", () => {
    expect(unresolvedKeys({ TYPED: "file", CLEARED: "file" }, { TYPED: "typed" }, ["TYPED", "CLEARED"])).toEqual([]);
  });

  it("keeps the plain-text file when a stored value won over a different file value", () => {
    const pending = unresolvedKeys({ RATE_LIMIT: "5" }, { RATE_LIMIT: "2" });
    expect(importOutcome([], pending)).toEqual({ complete: false, pending: ["RATE_LIMIT"], exitCode: 0 });
  });
});
