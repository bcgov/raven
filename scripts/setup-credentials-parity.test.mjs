import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = (name) => fileURLToPath(new URL(name, import.meta.url));
const describeHelper = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 15000 });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
};

describe("shared credential entrypoints", () => {
  it("uses the same capability contract through the macOS wrapper", () => {
    expect(describeHelper(process.execPath, [script("setup-credentials-mac.mjs"), "describe"]))
      .toEqual(describeHelper(process.execPath, [script("credential-flow.mjs"), "describe"]));
  });

  it.skipIf(process.platform !== "win32")("uses the same catalog and actions through Windows PowerShell", () => {
    expect(describeHelper("powershell.exe", ["-NoProfile", "-NonInteractive", "-File",
      script("setup-credentials.ps1"), "-Action", "describe"]))
      .toEqual(describeHelper(process.execPath, [script("credential-flow.mjs"), "describe"]));
  });
});
