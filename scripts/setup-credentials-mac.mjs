#!/usr/bin/env node
// setup-credentials-mac.mjs
// Stores RAVEN credentials in the macOS login keychain as a single
// generic-password item (service "raven", account "credentials") holding a
// base64-encoded JSON blob — the macOS counterpart of setup-credentials.ps1's
// DPAPI file. The keychain encrypts the blob at rest and scopes it to your
// macOS user; loadEnv() reads it back at server startup.
//
// Usage (from repo root, after `npm run build`):
//   node scripts/setup-credentials-mac.mjs                     # create/update, prompt by prompt
//   node scripts/setup-credentials-mac.mjs --verify            # list stored keys, masked
//   node scripts/setup-credentials-mac.mjs --import-env [file] # move a plain-text .env into the keychain
//   node scripts/setup-credentials-mac.mjs --set NAME          # store one setting (value is prompted)
//   node scripts/setup-credentials-mac.mjs --unset NAME        # remove one setting
//   node scripts/setup-credentials-mac.mjs --clear             # remove everything stored (asks first)
//
// RAVEN no longer reads ~/.raven/.env. Every setting, secret or not, lives in
// this keychain item (or in a real environment variable, which always wins).
// Values are never accepted on the command line, so they cannot end up in
// the process list or shell history.
//
// To delete stored credentials, use --clear. A large record is kept in
// several keychain items, so deleting only the "credentials" item by hand
// would leave the others behind.
//
// Set RAVEN_KEYCHAIN_SERVICE to use a scratch service name when testing.
//
// A record that fits in one `security -i` command (about 3 KB of settings) is
// one keychain item. A larger record is split across several items by
// writeKeychainRecord(), under accounts named credentials.<id>.<n>, with the
// ids in use listed in credentials.generations; all are shown in Keychain
// Access under the same service name. Builds of RAVEN older than this script
// cannot read a record stored in several items.

import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
const authModule = new URL("../packages/auth/dist/load-env.js", import.meta.url);
const bundledAuthModule = new URL("../runtime/node_modules/@nrs/auth/dist/load-env.js", import.meta.url);
const loadEnvModule = existsSync(authModule) ? authModule : bundledAuthModule;
const {
  readKeychainRecord,
  writeKeychainRecord,
  clearKeychainRecord,
  setKeychainEntry,
  deleteKeychainEntry,
  readLegacyEnvFile,
  keychainService,
  KEYCHAIN_ACCOUNT,
  KeychainReadError,
} = await import(loadEnvModule);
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
  SECTIONS,
} from "./setup-credentials-mac.lib.mjs";

const LEGACY_ENV_PATH = join(homedir(), ".raven", ".env");

/**
 * Settings from a plain-text .env file, for the one-time move into the
 * keychain. Values that an unquoted '#' cut short are reported and left out:
 * importing half a password would break authentication with no explanation.
 */
function readEnvFile(path = LEGACY_ENV_PATH) {
  const file = readLegacyEnvFile(path);
  if (!file) return null;
  const values = { ...file.values };
  for (const key of file.truncatedKeys) delete values[key];
  return { values, truncatedKeys: file.truncatedKeys };
}

function reportTruncated(truncatedKeys, path) {
  if (truncatedKeys.length === 0) return;
  console.log(`Not imported from ${path}, because an unquoted '#' cuts the value short there:`);
  console.log(`  ${truncatedKeys.join(", ")}`);
  console.log("  Store each one with: node scripts/setup-credentials-mac.mjs --set NAME");
  console.log("");
}

/** Name the settings that were refused because their value contains a line break. */
function reportMultiline(keys) {
  if (keys.length === 0) return;
  console.log(`Not stored, because the value contains a line break: ${keys.join(", ")}`);
}

/**
 * Closing advice about the plain-text file. Deleting it is only suggested
 * when nothing in it is still missing from the keychain (see importOutcome).
 */
function reportLegacyFile(path, outcome, unreadable = false) {
  if (!existsSync(path)) return;
  if (unreadable) {
    console.log(`  - Keep ${path}: it could not be read, so nothing was taken from it.`);
    console.log("    Fix its permissions and run this script with --import-env, then delete the file.");
    return;
  }
  if (outcome.complete) {
    console.log(`  - RAVEN no longer reads ${path}. Once the keys above look right, delete it:`);
    console.log(`      rm "${path}"`);
    return;
  }
  console.log(`  - Keep ${path} for now. These settings were not taken from it: ${outcome.pending.join(", ")}`);
  console.log("    Store each one with --set NAME (or confirm the stored value is the one you want), then delete the file.");
}

/**
 * One readline interface for the whole session — a fresh interface per
 * question would buffer and discard piped stdin, hanging every question
 * after the first. Sensitive questions suppress the echo of typed
 * characters; stdin ending early (Ctrl-D, short pipe) answers blank.
 */
function createPrompter() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let muted = false;
  let closed = false;
  let pending = null;
  const write = rl._writeToOutput.bind(rl);
  rl._writeToOutput = (s) => {
    if (!muted) write(s);
  };
  rl.on("close", () => {
    closed = true;
    pending?.("");
  });
  return {
    ask(question, { sensitive = false } = {}) {
      return new Promise((resolve) => {
        // stdin already ended (short pipe / Ctrl-D): keep remaining defaults.
        if (closed) {
          resolve("");
          return;
        }
        pending = resolve;
        if (sensitive) {
          process.stdout.write(`${question}: `);
          muted = true;
        }
        rl.question(sensitive ? "" : `${question}: `, (answer) => {
          if (sensitive) {
            muted = false;
            process.stdout.write("\n");
          }
          pending = null;
          resolve(normalizeAnswer(answer, { sensitive }));
        });
      });
    },
    close() {
      pending = null;
      rl.close();
    },
  };
}

let cli;
try {
  cli = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(`Error: ${err.message}`);
  console.error("Run with --help for usage.");
  process.exit(2);
}

if (cli.action === "help") {
  console.log("RAVEN credential setup (macOS Keychain)");
  console.log("");
  console.log("  (no arguments)        Create or update the stored settings, prompt by prompt");
  console.log("  --verify              List the stored setting names, values masked");
  console.log("  --import-env [file]   Move a plain-text .env file into the keychain (default ~/.raven/.env)");
  console.log("  --set NAME            Store one setting; the value is prompted, never passed as an argument");
  console.log("  --unset NAME          Remove one setting");
  console.log("  --clear               Remove everything stored, after a yes/no question");
  console.log("");
  console.log("Setting names are listed in .env.example. An environment variable of the same");
  console.log("name always wins over the stored value.");
  process.exit(0);
}

/** Read the stored record or exit with the reason; null when no item exists. */
function readStoredOrExit() {
  try {
    return readKeychainRecord();
  } catch (err) {
    if (!(err instanceof KeychainReadError)) throw err;
    console.error(err.message);
    process.exit(1);
  }
}

// --- Import mode ---
if (cli.action === "import") {
  const path = cli.path ?? LEGACY_ENV_PATH;
  const file = readEnvFile(path);
  if (!file) {
    console.error(`Could not read ${path}.`);
    process.exit(1);
  }
  const existing = readStoredOrExit() ?? {};
  const result = mergeEnvFile(existing, file.values);
  console.log("");
  reportTruncated(file.truncatedKeys, path);
  if (result.imported.length > 0) {
    try {
      writeKeychainRecord(result.record);
    } catch (err) {
      console.error(`Could not write to the login keychain (locked or access denied): ${err.message}`);
      process.exit(1);
    }
    console.log(`Imported ${result.imported.length} setting(s) into the login keychain:`);
    console.log(`  ${result.imported.join(", ")}`);
  } else {
    console.log("Nothing to import.");
  }
  if (result.alreadyStored.length > 0) {
    console.log(`Already stored, left unchanged (use --set NAME to replace): ${result.alreadyStored.join(", ")}`);
  }
  if (result.invalid.length > 0) {
    console.log(`Ignored, not valid setting names: ${result.invalid.join(", ")}`);
  }
  reportMultiline(result.multiline);
  console.log("");
  console.log("Next steps:");
  console.log("  - Run this script with --verify to confirm the stored keys.");
  const outcome = importOutcome([...file.truncatedKeys, ...result.multiline], result.alreadyStored);
  reportLegacyFile(path, outcome);
  process.exit(outcome.exitCode);
}

// --- Unset mode ---
if (cli.action === "unset") {
  let removed;
  try {
    removed = deleteKeychainEntry(cli.key);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  console.log(removed ? `Removed ${cli.key}.` : `${cli.key} is not stored; nothing changed.`);
  process.exit(0);
}

// --- Verify mode ---
if (cli.action === "verify") {
  let stored;
  try {
    stored = readKeychainRecord();
  } catch (err) {
    if (!(err instanceof KeychainReadError)) throw err;
    console.log(err.message);
    process.exit(1);
  }
  if (!stored) {
    console.log(`No keychain item found (service "${keychainService()}", account "${KEYCHAIN_ACCOUNT}").`);
    console.log("Run this script without --verify to create one.");
    process.exit(1);
  }
  console.log(`Stored credential keys (service "${keychainService()}"):`);
  for (const [key, value] of Object.entries(stored)) {
    console.log(`  ${key}: ${mask(value)}`);
  }
  process.exit(0);
}

// One readline interface for the whole session (see createPrompter's doc
// comment) — created before the existing-record read so it is also
// available for the overwrite confirmation below, if needed.
const prompter = createPrompter();

// --- Clear mode ---
if (cli.action === "clear") {
  const answer = await prompter.ask(
    `Remove every RAVEN setting stored in the login keychain (service "${keychainService()}")? (yes/no)`,
  );
  prompter.close();
  if (answer.trim().toLowerCase() !== "yes") {
    console.log("Nothing changed.");
    process.exit(1);
  }
  try {
    console.log(clearKeychainRecord() ? "Removed the stored settings." : "Nothing was stored.");
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  process.exit(0);
}

// --- Set mode ---
if (cli.action === "set") {
  const sensitive = isSensitiveName(cli.key);
  const answer = await prompter.ask(`Value for ${cli.key}`, { sensitive });
  prompter.close();
  if (!answer) {
    console.log("No value entered; nothing changed.");
    process.exit(1);
  }
  if (hasLineBreak(answer)) {
    console.error(`${cli.key} was not stored: the value contains a line break.`);
    process.exit(1);
  }
  try {
    setKeychainEntry(cli.key, answer);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  console.log(`Stored ${cli.key} in the login keychain.`);
  process.exit(0);
}

// --- Setup mode ---
console.log("");
console.log("RAVEN Credential Setup (macOS Keychain)");
console.log("=======================================");
console.log("Credentials are stored in your login keychain, encrypted at rest and");
console.log("scoped to your macOS user account. Leave any prompt blank to keep the");
console.log("existing value (or skip an optional integration). Type :clear to erase a value.");
console.log("Settings without a prompt here (see .env.example) are stored with --set NAME.");
console.log("");

let existing;
try {
  existing = readKeychainRecord() ?? {};
} catch (err) {
  if (!(err instanceof KeychainReadError)) throw err;
  console.log("Existing keychain item could not be read — continuing will overwrite it.");
  const answer = await prompter.ask("Overwrite the unreadable keychain item? (yes/no)");
  if (answer.trim().toLowerCase() !== "yes") {
    prompter.close();
    process.exit(1);
  }
  existing = {};
}

const promptedKeys = SECTIONS.flatMap((s) => s.fields.map(([name]) => name));
const envFile = readEnvFile();
// The file is there but could not be read: nothing is imported from it, and
// the closing advice must not suggest deleting it.
const legacyUnreadable = envFile === null && existsSync(LEGACY_ENV_PATH);
const envValues = envFile?.values ?? {};
// Blank answers keep these: keychain values first, then ~/.raven/.env values
// for prompted keys (first-run migration), plus keychain-only extras.
const defaults = seedDefaults(promptedKeys, envValues, existing);
const record = { ...defaults };

if (Object.keys(existing).length > 0) {
  console.log("Existing keychain credentials found - press Enter to keep each value.");
  console.log("");
}
if (promptedKeys.some((k) => !existing[k] && defaults[k])) {
  console.log("Values found in ~/.raven/.env will be imported for any prompt you leave blank.");
  console.log("");
}
if (envFile) reportTruncated(envFile.truncatedKeys, LEGACY_ENV_PATH);

// Names answered at a prompt (a typed value or :clear). The answer stands, so
// a different value in ~/.raven/.env is not something still to store.
const answered = [];
for (const section of SECTIONS) {
  if (section.header) {
    console.log("");
    console.log(section.header);
    if (section.note) console.log(section.note);
  }
  for (const [name, label, sensitive] of section.fields) {
    const hint = existing[name] ? " [Enter to keep; :clear to erase]" : defaults[name] ? " [import from .env; :clear to erase]" : "";
    const answer = await prompter.ask(`${label}${hint}`, { sensitive });
    if (answer) answered.push(name);
    if (!applyAnswer(record, name, answer)) {
      console.log(`  ${name} was not changed: the value contains a line break.`);
    }
  }
}
prompter.close();

console.log("");

const validationErrors = validateRecord(record);
if (validationErrors.length > 0) {
  for (const message of validationErrors) {
    console.error(`Error: ${message}`);
  }
  process.exit(1);
}

// Settings in ~/.raven/.env that have no prompt above (rate limits, paths,
// flags) move across as well, so one run of this script empties the file's
// job. Prompted keys are excluded: their answers, including :clear, stand.
const unprompted = Object.fromEntries(Object.entries(envValues).filter(([key]) => !promptedKeys.includes(key)));
const carried = mergeEnvFile(record, unprompted);

try {
  writeKeychainRecord(carried.record);
} catch (err) {
  console.error(`Could not write to the login keychain (locked or access denied): ${err.message}`);
  process.exit(1);
}

console.log(`Credentials saved to the login keychain (service "${keychainService()}", account "${KEYCHAIN_ACCOUNT}").`);
console.log("");
if (carried.imported.length > 0) {
  console.log(`Also imported from ~/.raven/.env: ${carried.imported.join(", ")}`);
}
if (carried.invalid.length > 0) {
  console.log(`Ignored in ~/.raven/.env, not valid setting names: ${carried.invalid.join(", ")}`);
}
const multilineDefaults = promptedKeys.filter((key) => envValues[key] && hasLineBreak(envValues[key]));
reportMultiline([...multilineDefaults, ...carried.multiline]);
console.log("");
console.log("Next steps:");
console.log("  - Run this script again with --verify to confirm the stored keys.");
// The file may only be deleted when nothing in it is missing from the saved
// record: skipped values, and values that differ from a stored one that won.
reportLegacyFile(
  LEGACY_ENV_PATH,
  importOutcome(envFile?.truncatedKeys ?? [], unresolvedKeys(envValues, carried.record, answered)),
  legacyUnreadable,
);
