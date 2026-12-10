import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KEY_PATTERN, SECTIONS, SENSITIVE_PATTERN } from "./setup-credentials-mac.lib.mjs";

// The Windows script cannot import the shared prompt list, so this test reads
// its source and fails when the two setup scripts drift apart.
const ps1 = readFileSync(new URL("./setup-credentials.ps1", import.meta.url), "utf-8");

/** [name, sensitive] for every Prompt-Value call, in file order. */
const windowsPrompts = [...ps1.matchAll(/=\s*Prompt-Value\s+"([A-Z0-9_]+)"\s+"[^"]*"(\s+-isSensitive\s+\$true)?/g)].map(
  ([, name, sensitive]) => [name, Boolean(sensitive)],
);
const macPrompts = SECTIONS.flatMap((section) => section.fields.map(([name, , sensitive]) => [name, sensitive]));

/** The single-quoted regex a PowerShell function matches its argument against. */
function ps1Pattern(functionName) {
  const body = new RegExp(`function ${functionName}\\b[^}]*-cmatch '([^']+)'`).exec(ps1);
  return body?.[1];
}

describe("setup script parity (macOS and Windows)", () => {
  it("prompts for the same settings, in the same order, with the same sensitive flags", () => {
    expect(windowsPrompts.length).toBeGreaterThan(0);
    expect(windowsPrompts).toEqual(macPrompts);
  });

  it("stores every setting the Windows script prompts for", () => {
    const saved = new Set([...ps1.matchAll(/\$creds\["([A-Z0-9_]+)"\]\s*=/g)].map(([, name]) => name));
    expect(windowsPrompts.map(([name]) => name).filter((name) => !saved.has(name))).toEqual([]);
  });

  it("hides typed input for exactly the names the sensitive pattern covers", () => {
    for (const [name, sensitive] of macPrompts) {
      expect([name, SENSITIVE_PATTERN.test(name)]).toEqual([name, sensitive]);
    }
  });

  it("uses the same sensitive-name and setting-name patterns", () => {
    expect(ps1Pattern("Test-SensitiveName")).toBe(SENSITIVE_PATTERN.source);
    expect(ps1Pattern("Test-SettingName")).toBe(KEY_PATTERN.source);
  });

  it("offers the same modes", () => {
    for (const flag of ["-Verify", "-ImportEnv", "-Set", "-Unset"]) {
      expect(ps1).toContain(`setup-credentials.ps1 ${flag}`);
    }
  });
});
