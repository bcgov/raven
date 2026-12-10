// CI helper for check-windows-credentials.ps1: load the DPAPI file through
// the real loadEnv() (real powershell.exe, real DPAPI) and compare the result
// with what the caller expects. Fake values only.
//
// Usage: node check-windows-loader.mjs <home> <expected.json>
//   expected.json: { "present": { NAME: value }, "absent": [NAME],
//                    "warnings": [substring that some warning must contain] }
import { readFileSync } from "node:fs";

const [home, expectedPath] = process.argv.slice(2);
const expected = JSON.parse(readFileSync(expectedPath, "utf-8").replace(/^﻿/, ""));
const { loadEnv } = await import(new URL("../../packages/auth/dist/load-env.js", import.meta.url));

for (const name of [...Object.keys(expected.present ?? {}), ...(expected.absent ?? [])]) {
  delete process.env[name];
}
const warnings = [];
loadEnv({ platform: "win32", home, warn: (message) => warnings.push(message) });

const problems = [];
for (const [name, value] of Object.entries(expected.present ?? {})) {
  if (process.env[name] !== value) problems.push(`${name}: expected the stored value, got ${process.env[name] === undefined ? "nothing" : "a different value"}`);
}
for (const name of expected.absent ?? []) {
  if (process.env[name] !== undefined) problems.push(`${name}: expected to be unset, but it was loaded`);
}
for (const text of expected.warnings ?? []) {
  if (!warnings.some((warning) => warning.includes(text))) problems.push(`no warning contains "${text}"`);
}
if ((expected.warnings ?? []).length === 0 && warnings.length > 0) {
  problems.push(`unexpected warning(s): ${warnings.join(" | ")}`);
}

if (problems.length > 0) {
  console.log(problems.join("; ")); // stdout: the calling script captures it
  process.exit(1);
}
console.log(`loader ok (${Object.keys(expected.present ?? {}).length} loaded, ${warnings.length} warning(s))`);
