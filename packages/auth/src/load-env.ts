import { parse } from "dotenv";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { execFileSync, type StdioOptions } from "node:child_process";

/** Writes one diagnostic line; defaults to stderr (stdout is the MCP stdio transport). */
export type WarnFn = (message: string) => void;

const defaultWarn: WarnFn = (message) => console.error(message);

/** Injection points for tests; production callers pass nothing. */
export interface LoadEnvOptions {
  /** Platform to load for (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Home directory holding `.raven/` (defaults to os.homedir()). */
  home?: string;
  /** Replacement for the macOS `security` binary. */
  keychainExec?: KeychainExec;
  /** Replacement for the Windows PowerShell call. */
  dpapiExec?: DpapiExec;
  /** Receives warnings instead of stderr. */
  warn?: WarnFn;
}

/**
 * Load RAVEN settings and credentials from the operating system's credential
 * store into process.env.
 *
 * - macOS: the login keychain item written by scripts/setup-credentials-mac.mjs
 * - Windows: the DPAPI-encrypted ~/.raven/.env.dpapi written by
 *   scripts/setup-credentials.ps1
 * - Linux and other platforms: no store; settings come from real environment
 *   variables
 *
 * Only variables that are NOT already set are written, so explicit
 * environment variables (from the shell or an MCP client config) always win.
 *
 * The plain-text ~/.raven/.env file is not read on any platform. If one is
 * still present, a warning says how to move it. A store that exists but
 * cannot be read (locked keychain, corrupt record, failed decryption) is
 * reported on stderr instead of being skipped silently, because there is no
 * fallback to cover for it.
 *
 * Call this once at server startup before initialising any clients.
 */
export function loadEnv(options: LoadEnvOptions = {}): void {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? homedir();
  const warn = options.warn ?? defaultWarn;

  if (platform === "win32") {
    loadDpapi({ path: join(home, ".raven", ".env.dpapi"), exec: options.dpapiExec, warn });
  } else if (platform === "darwin") {
    loadKeychain(options.keychainExec, warn);
  }

  warnLegacyEnvFile(join(home, ".raven", ".env"), platform, warn);
}

/**
 * Read one setting from process.env. Returns undefined when the variable is
 * unset or empty.
 *
 * Settings reach process.env from real environment variables or from the OS
 * credential store via loadEnv(), which every RAVEN entry point calls at
 * startup. This function never reads a file.
 */
export function loadEnvVar(name: string): string | undefined {
  return process.env[name] || undefined;
}

/**
 * The credential setup script for the platform, or undefined where there is
 * no credential store (Linux).
 */
export function credentialSetupCommand(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "darwin") return "node scripts/setup-credentials-mac.mjs";
  if (platform === "win32") return "powershell -ExecutionPolicy Bypass -File scripts\\setup-credentials.ps1";
  return undefined;
}

/** The setup-script command that imports a leftover plain-text file, where a store exists. */
function importEnvCommand(platform: NodeJS.Platform): string | undefined {
  const command = credentialSetupCommand(platform);
  if (!command) return undefined;
  return `${command} ${platform === "win32" ? "-ImportEnv" : "--import-env"}`;
}

/**
 * Text for "X is not set" errors: where a missing setting belongs.
 *
 * When a plain-text ~/.raven/.env is still on disk, the text also says that
 * the file is no longer read. MCP clients hide a server's stderr, so this is
 * the only place a user who has just upgraded sees why their settings went
 * missing. The text reaches the model as a tool error, so it says to ask the
 * user to run the import rather than run it.
 */
export function credentialSetupHint(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const command = credentialSetupCommand(platform);
  const hint = command
    ? `Store it with the RAVEN credential setup script (${command}) or set it as an environment variable.`
    : "Set it as an environment variable.";
  const envPath = join(home, ".raven", ".env");
  if (!existsSync(envPath)) return hint;
  const importCommand = importEnvCommand(platform);
  return (
    `${hint} Note: ${envPath} exists but is no longer read. ` +
    (importCommand
      ? `Ask the user to run "${importCommand}" in a terminal to move its settings into the OS credential store; do not run it for them.`
      : "Its values must be provided as environment variables.")
  );
}

/** Warn when the retired plain-text file is still on disk. Its contents are never read here. */
function warnLegacyEnvFile(envPath: string, platform: NodeJS.Platform, warn: WarnFn): void {
  if (!existsSync(envPath)) return;
  const importCommand = importEnvCommand(platform);
  warn(
    `[raven] ${envPath} is no longer read. ` +
      (importCommand
        ? `Move its settings into the OS credential store with "${importCommand}", then delete the file.`
        : "Set its values as environment variables, then delete the file."),
  );
}

/** Result of reading a plain-text .env file for a one-time import. */
export interface LegacyEnvFile {
  /** Parsed KEY=value pairs. */
  values: Record<string, string>;
  /** Keys whose value was cut short at an unquoted '#' (see findUnquotedHashKeys). */
  truncatedKeys: string[];
}

/**
 * Parse a plain-text .env file so the setup scripts can import it into the
 * credential store. Not used at server startup. Returns null when the file
 * is missing or unreadable.
 */
export function readLegacyEnvFile(envPath = join(homedir(), ".raven", ".env")): LegacyEnvFile | null {
  let content: string;
  try {
    content = readFileSync(envPath, "utf-8");
  } catch {
    return null;
  }
  return { values: parse(content), truncatedKeys: findUnquotedHashKeys(content) };
}

/**
 * Find keys whose unquoted value contains a '#' glued to surrounding text.
 * dotenv treats an unquoted '#' as the start of an inline comment, so such
 * values are silently truncated — a common cause of broken authentication
 * when a password contains '#'. Values wrapped in quotes are safe, and a
 * '#' preceded by whitespace is assumed to be an intentional comment.
 */
export function findUnquotedHashKeys(content: string): string[] {
  // dotenv's quoted-value grammar: the opening delimiter must be closed
  // (backslash-escaped delimiters allowed inside, newlines allowed for
  // multiline values) and followed only by whitespace and an optional
  // comment before the end of the line — otherwise dotenv backtracks and
  // treats the whole value as unquoted.
  const quotedValue: Record<string, RegExp> = {
    '"': /^"(?:\\"|[^"])*"[ \t]*(?:#[^\n]*)?(?=\n|$)/,
    "'": /^'(?:\\'|[^'])*'[ \t]*(?:#[^\n]*)?(?=\n|$)/,
    "`": /^`(?:\\`|[^`])*`[ \t]*(?:#[^\n]*)?(?=\n|$)/,
  };
  const keys: string[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!.match(/^\s*(?:export\s+)?([\w.-]+)\s*=(.*)$/);
    if (!m) continue;
    // Keep the raw (untrimmed) value so "KEY= #comment" reads as a comment
    // separated by whitespace rather than a '#' glued to the '=' sign.
    const rawValue = m[2]!;
    const value = rawValue.trimStart();
    if (!value) continue;
    const re = quotedValue[value[0]!];
    if (re) {
      // Join with the following lines so a valid multiline quoted value is
      // recognized; skip its continuation lines when it closes.
      const closed = [value, ...lines.slice(i + 1)].join("\n").match(re);
      if (closed) {
        i += closed[0].split("\n").length - 1;
        continue;
      }
    }
    if (/(^|\S)#/.test(rawValue)) keys.push(m[1]!);
  }
  return keys;
}

/** Keychain item coordinates; the service can be overridden for testing. */
export const KEYCHAIN_ACCOUNT = "credentials";
const DEFAULT_KEYCHAIN_SERVICE = "raven";

/** Encode a credential record as the base64 JSON blob stored in the keychain. */
export function encodeKeychainBlob(record: Record<string, string>): string {
  return Buffer.from(JSON.stringify(record), "utf-8").toString("base64");
}

/**
 * Decode the keychain blob back into a credential record. Non-string values
 * are dropped. Throws on malformed input — readKeychainRecord() wraps the
 * throw as KeychainReadError; loadKeychain() reports it as a warning.
 */
export function decodeKeychainBlob(blob: string): Record<string, string> {
  const parsed = JSON.parse(Buffer.from(blob.trim(), "base64").toString("utf-8")) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Keychain blob is not a JSON object");
  }
  const record: Record<string, string> = {};
  for (const [key, val] of Object.entries(parsed)) {
    if (typeof val === "string") record[key] = val;
  }
  return record;
}

/** Minimal execFileSync shape so tests can inject a fake `security` binary. */
export type KeychainExec = (
  cmd: string,
  args: string[],
  opts: { encoding?: "utf-8"; timeout?: number; stdio?: unknown; input?: string },
) => string;

const SECURITY_BIN = "/usr/bin/security";

/** Keychain service name; RAVEN_KEYCHAIN_SERVICE overrides it for testing. */
export function keychainService(): string {
  const value = process.env["RAVEN_KEYCHAIN_SERVICE"] || DEFAULT_KEYCHAIN_SERVICE;
  if (!/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error("RAVEN_KEYCHAIN_SERVICE must match /^[A-Za-z0-9._-]+$/");
  }
  return value;
}

/**
 * Thrown by readKeychainRecord() when the keychain item exists but cannot be
 * read: the keychain is locked and the unlock prompt was dismissed, access
 * was denied, `security` timed out, or the stored blob is corrupt. Distinct
 * from "item does not exist" (which readKeychainRecord reports as null) so
 * callers never mistake a transient read failure for an empty record.
 */
export class KeychainReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeychainReadError";
  }
}

/** True when a `security` failure means "no such item" (errSecItemNotFound). */
function isKeychainItemNotFound(err: unknown): boolean {
  const status = (err as { status?: number } | null | undefined)?.status;
  if (status === 44) return true;
  const message = err instanceof Error ? err.message : String(err);
  return /could not be found/i.test(message);
}

/**
 * A record too large for one keychain item is split across several. The main
 * item then holds this marker — `raven-chunked:1:<generation>:<count>` —
 * instead of the blob, and the pieces live under the accounts
 * `credentials.<generation>.<n>`. A record that fits in one item is stored
 * exactly as before, so small records stay readable by older builds.
 */
const CHUNK_MARKER = /^raven-chunked:1:([a-f0-9]{8}):(\d{1,2})$/;
const MAX_CHUNKS = 16;

function chunkAccount(generation: string, index: number): string {
  return `${KEYCHAIN_ACCOUNT}.${generation}.${index}`;
}

/** Read one generic-password value; null when the item does not exist. */
function findKeychainValue(service: string, account: string, exec: KeychainExec): string | null {
  try {
    return exec(SECURITY_BIN, ["find-generic-password", "-s", service, "-a", account, "-w"], {
      encoding: "utf-8",
      timeout: 10_000,
      // Suppress stderr so security warnings don't leak to stdout (MCP stdio transport)
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch (err) {
    if (isKeychainItemNotFound(err)) return null;
    const message = err instanceof Error ? err.message : String(err);
    throw new KeychainReadError(
      `Keychain item exists but could not be read (locked, access denied, or corrupt): ${message}`,
    );
  }
}

/**
 * The decode failure is reported without the parser's own message: a JSON
 * syntax error quotes the text it choked on, which here is credential data.
 */
const CORRUPT_MESSAGE = "Keychain item exists but could not be read (locked, access denied, or corrupt): stored data is not a valid credential record";

/**
 * Read the RAVEN credential blob from the login keychain. Returns null ONLY
 * when the item does not exist. Any other read failure (locked keychain,
 * access denied, `security` unavailable) or a corrupt/malformed blob throws
 * KeychainReadError instead — treating those as "no credentials stored"
 * would let a caller like setKeychainEntry silently overwrite every stored
 * credential with just the one new key.
 */
export function readKeychainRecord(
  exec: KeychainExec = execFileSync as unknown as KeychainExec,
): Record<string, string> | null {
  const service = keychainService(); // throws before exec on an invalid service name
  let main = findKeychainValue(service, KEYCHAIN_ACCOUNT, exec);

  // A setup-script write that lands between reading the main item and reading
  // its pieces removes those pieces. That is not corruption: the main item
  // now points at a complete new record, so read again. Bounded, and only
  // when the main item really changed.
  for (let attempt = 0; ; attempt++) {
    if (main === null) return null;
    const blob = readKeychainBlob(service, main, exec);
    if (blob !== null) {
      try {
        return decodeKeychainBlob(blob);
      } catch {
        throw new KeychainReadError(CORRUPT_MESSAGE);
      }
    }
    const latest = findKeychainValue(service, KEYCHAIN_ACCOUNT, exec);
    if (latest === main || attempt >= MAX_READ_RETRIES) throw new KeychainReadError(CORRUPT_MESSAGE);
    main = latest;
  }
}

const MAX_READ_RETRIES = 2;

/**
 * The encoded record a main-item value stands for: the value itself, or the
 * joined pieces it points at. Returns null when a piece is missing.
 */
function readKeychainBlob(service: string, main: string, exec: KeychainExec): string | null {
  const marker = CHUNK_MARKER.exec(main);
  if (!marker) return main;
  const generation = marker[1]!;
  const count = Number(marker[2]);
  if (count < 1 || count > MAX_CHUNKS) throw new KeychainReadError(CORRUPT_MESSAGE);
  const pieces: string[] = [];
  for (let i = 1; i <= count; i++) {
    const piece = findKeychainValue(service, chunkAccount(generation, i), exec);
    if (piece === null) return null;
    pieces.push(piece);
  }
  return pieces.join("");
}

/** `security -i` reads each command through a 4096-byte buffer (measured: 4095-byte chunks). */
const SECURITY_MAX_LINE = 4095;

function addPasswordLine(service: string, account: string, value: string): string {
  return `add-generic-password -U -s ${service} -a ${account} -w ${value}\n`;
}

/**
 * Store one value with `security -i`, so it travels on stdin and never in the
 * process argument list where any same-user process could momentarily see it.
 *
 * `security -i` executes stdin in SECURITY_MAX_LINE-byte chunks: an oversized
 * command line would have its first chunk run (replacing the item with a
 * truncated value) before the tail fails. The line is therefore measured and
 * rejected before `security` is invoked at all.
 */
function addKeychainValue(service: string, account: string, value: string, exec: KeychainExec): void {
  const line = addPasswordLine(service, account, value);
  if (Buffer.byteLength(line, "utf-8") > SECURITY_MAX_LINE) {
    throw new Error("Internal error: keychain command line exceeds the security -i limit.");
  }
  exec(SECURITY_BIN, ["-i"], {
    encoding: "utf-8",
    timeout: 10_000,
    input: line,
    stdio: ["pipe", "ignore", "ignore"],
  });
}

/**
 * Remove one keychain item by account name (the name is not secret).
 * Reports "absent" when there was nothing to remove and "failed" when the
 * item may still be there (for example, the keychain is locked).
 */
function deleteKeychainValue(
  service: string,
  account: string,
  exec: KeychainExec,
): "deleted" | "absent" | "failed" {
  try {
    exec(SECURITY_BIN, ["delete-generic-password", "-s", service, "-a", account], {
      encoding: "utf-8",
      timeout: 10_000,
      stdio: ["ignore", "ignore", "ignore"],
    });
    return "deleted";
  } catch (err) {
    return isKeychainItemNotFound(err) ? "absent" : "failed";
  }
}

/**
 * Every generation that may still have pieces in the keychain is listed in
 * one small item, written BEFORE the first piece of a new generation. A
 * write that is interrupted at any point therefore leaves a record of what
 * it created, and the next write removes it. Without this list, pieces of an
 * abandoned generation would stay in the keychain, holding credential data
 * that nothing points at.
 */
const GENERATIONS_ACCOUNT = `${KEYCHAIN_ACCOUNT}.generations`;
const GENERATIONS_VALUE = /^raven-generations:1:([a-f0-9]{8}(?:,[a-f0-9]{8})*)$/;

/**
 * The listed generations; empty when there is no list. A list that exists
 * but cannot be read throws (KeychainReadError): treating it as empty would
 * let a write or a clear drop it and leave the pieces it names untracked.
 * A list whose text is not in the expected form names nothing usable.
 */
function readGenerations(service: string, exec: KeychainExec): string[] {
  const value = findKeychainValue(service, GENERATIONS_ACCOUNT, exec);
  const match = value === null ? null : GENERATIONS_VALUE.exec(value);
  return match ? match[1]!.split(",") : [];
}

function writeGenerations(service: string, generations: string[], exec: KeychainExec): void {
  if (generations.length === 0) {
    deleteKeychainValue(service, GENERATIONS_ACCOUNT, exec);
  } else {
    addKeychainValue(service, GENERATIONS_ACCOUNT, `raven-generations:1:${generations.join(",")}`, exec);
  }
}

/**
 * Remove every piece of one generation. Returns false when a piece could not
 * be removed and may still exist.
 *
 * Every slot is tried, not only up to the first missing one: an earlier
 * attempt may have removed piece 1 and then failed on piece 2, and stopping
 * at the gap would leave the later pieces behind while reporting success.
 */
function deleteGeneration(service: string, generation: string, exec: KeychainExec): boolean {
  let removedAll = true;
  for (let i = 1; i <= MAX_CHUNKS; i++) {
    if (deleteKeychainValue(service, chunkAccount(generation, i), exec) === "failed") removedAll = false;
  }
  return removedAll;
}

function withKeychainLock<T>(service: string, update: () => T): T {
  return withCredentialLock(join(homedir(), ".raven", `${service}.keychain.lock`), update);
}

function withCredentialLock<T>(path: string, update: () => T): T {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + 30_000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  let fd: number;
  for (;;) {
    try {
      fd = openSync(path, "wx", 0o600);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (performance.now() >= deadline) {
        throw Object.assign(new Error(
          `Another Raven credential update holds ${path}. Retry when it finishes; ` +
          "if the owner has exited, remove the lock file and retry.",
        ), { code: "credential-store-busy" });
      }
      Atomics.wait(wait, 0, 0, 25);
    }
  }
  try {
    writeSync(fd, String(process.pid));
    return update();
  } finally {
    try { closeSync(fd); }
    finally { unlinkSync(path); }
  }
}

/**
 * Replace the RAVEN credential record in the login keychain. Throws on failure.
 *
 * A record that fits in one `security -i` command is written as a single
 * item. A larger one is split: its generation is recorded, the pieces are
 * written, and only then is the main item switched to point at them, so a
 * failure part-way leaves the previous record intact. Afterwards every piece
 * that does not belong to the live record is removed — those of the record
 * just replaced and any left behind by an earlier interrupted write.
 */
export function writeKeychainRecord(
  record: Record<string, string>,
  exec: KeychainExec = execFileSync as unknown as KeychainExec,
): void {
  const service = keychainService(); // throws before exec on an invalid service name
  withKeychainLock(service, () => writeKeychainRecordUnlocked(record, service, exec));
}

/** Reread, validate and update a keychain record under the same lock as writes and clears. */
export function updateKeychainRecord(
  update: (current: Record<string, string>) => Record<string, string>,
  exec: KeychainExec = execFileSync as unknown as KeychainExec,
): void {
  const service = keychainService();
  withKeychainLock(service, () => {
    const record = update(readKeychainRecord(exec) ?? {});
    writeKeychainRecordUnlocked(record, service, exec);
  });
}

function addChunkedKeychainValue(
  service: string, blob: string, known: Set<string>, exec: KeychainExec,
): string {
  // Never reuse a generation whose pieces the subsequent cleanup may remove.
  let generation: string;
  do {
    generation = randomBytes(4).toString("hex");
  } while (known.has(generation));
  const overhead = Buffer.byteLength(addPasswordLine(service, chunkAccount(generation, MAX_CHUNKS), ""), "utf-8");
  const pieceSize = SECURITY_MAX_LINE - overhead;
  const count = Math.ceil(blob.length / pieceSize);
  if (pieceSize < 1 || count > MAX_CHUNKS) {
    throw new Error(
      `Keychain record too large (${blob.length} bytes encoded; limit about ${MAX_CHUNKS * Math.max(pieceSize, 0)}). Remove unused entries.`,
    );
  }
  writeGenerations(service, [...known, generation], exec);
  for (let i = 1; i <= count; i++) {
    addKeychainValue(service, chunkAccount(generation, i), blob.slice((i - 1) * pieceSize, i * pieceSize), exec);
  }
  addKeychainValue(service, KEYCHAIN_ACCOUNT, `raven-chunked:1:${generation}:${count}`, exec);
  return generation;
}

function writeKeychainRecordUnlocked(record: Record<string, string>, service: string, exec: KeychainExec): void {
  const blob = encodeKeychainBlob(record);

  // Generations that may have pieces: the listed ones, plus the one the main
  // item points at now (listed already unless the list was lost).
  const known = new Set(readGenerations(service, exec));
  try {
    const current = findKeychainValue(service, KEYCHAIN_ACCOUNT, exec);
    const marker = current === null ? null : CHUNK_MARKER.exec(current);
    if (marker) known.add(marker[1]!);
  } catch {
    // Unreadable main item: it is about to be replaced.
  }

  let live: string | null = null;
  const singleLine = Buffer.byteLength(addPasswordLine(service, KEYCHAIN_ACCOUNT, blob), "utf-8");
  if (singleLine <= SECURITY_MAX_LINE) {
    addKeychainValue(service, KEYCHAIN_ACCOUNT, blob, exec);
  } else {
    live = addChunkedKeychainValue(service, blob, known, exec);
  }

  // The new record is in place. Remove everything else; a generation whose
  // pieces could not be removed stays listed for the next write.
  const remaining = live ? [live] : [];
  for (const generation of known) {
    if (!deleteGeneration(service, generation, exec)) remaining.push(generation);
  }
  try {
    writeGenerations(service, remaining, exec);
  } catch {
    // The record itself is written; a stale list only means a repeated cleanup later.
  }
}

/**
 * Remove the RAVEN credential record from the login keychain: the main item,
 * every piece of a split record, and the generation list. Returns true when
 * something was removed. Throws when an item may still exist afterwards.
 */
export function clearKeychainRecord(
  exec: KeychainExec = execFileSync as unknown as KeychainExec,
): boolean {
  const service = keychainService();
  return withKeychainLock(service, () => clearKeychainRecordUnlocked(service, exec));
}

function clearKeychainRecordUnlocked(service: string, exec: KeychainExec): boolean {
  const known = new Set(readGenerations(service, exec));
  let hadMain = false;
  try {
    const current = findKeychainValue(service, KEYCHAIN_ACCOUNT, exec);
    hadMain = current !== null;
    const marker = current === null ? null : CHUNK_MARKER.exec(current);
    if (marker) known.add(marker[1]!);
  } catch {
    hadMain = true; // exists but unreadable; still try to remove it
  }

  const failed: string[] = [];
  for (const generation of known) {
    if (!deleteGeneration(service, generation, exec)) failed.push(generation);
  }
  if (failed.length > 0) {
    throw new Error("Could not remove every stored item from the login keychain (locked or access denied). Nothing else was removed; try again.");
  }
  if (deleteKeychainValue(service, KEYCHAIN_ACCOUNT, exec) === "failed") {
    throw new Error("Could not remove the stored record from the login keychain (locked or access denied).");
  }
  deleteKeychainValue(service, GENERATIONS_ACCOUNT, exec);
  return hadMain || known.size > 0;
}

/** Keys stored in the keychain blob are environment-variable names. */
export const KEYCHAIN_KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/**
 * Set one key in the keychain blob, creating the item if needed. Other keys
 * are preserved. Throws on an invalid key, an empty value, or a write failure.
 * The read-modify-write shares the same lock as whole-record writes and clears.
 */
export function setKeychainEntry(
  key: string,
  value: string,
  exec: KeychainExec = execFileSync as unknown as KeychainExec,
): void {
  if (!KEYCHAIN_KEY_PATTERN.test(key)) {
    throw new Error(`Invalid keychain key "${key}": expected an UPPER_SNAKE_CASE name.`);
  }
  if (!value) {
    throw new Error(`Refusing to store an empty value for ${key}.`);
  }
  const service = keychainService();
  withKeychainLock(service, () => {
    const record = readKeychainRecord(exec) ?? {};
    record[key] = value;
    writeKeychainRecordUnlocked(record, service, exec);
  });
}

/**
 * Remove one key from the keychain blob. Returns true when the key existed.
 * Never creates the item; a missing item or key is not an error.
 */
export function deleteKeychainEntry(
  key: string,
  exec: KeychainExec = execFileSync as unknown as KeychainExec,
): boolean {
  const service = keychainService();
  return withKeychainLock(service, () => {
    const record = readKeychainRecord(exec);
    if (!record || !(key in record)) return false;
    delete record[key];
    writeKeychainRecordUnlocked(record, service, exec);
    return true;
  });
}

/**
 * Read the RAVEN credential blob from the macOS login keychain and merge it
 * into process.env. Values are only written when the key is NOT already
 * set, preserving the explicit-env-var-wins contract. Stored empty values
 * remain unset so cleared optional settings use their defaults.
 *
 * A missing item is silent: nothing has been set up yet, and each server
 * reports the settings it needs. An item that exists but cannot be read is
 * reported through `warn` — never thrown — so a server that needs no stored
 * credentials still starts.
 */
export function loadKeychain(exec?: KeychainExec, warn: WarnFn = defaultWarn): void {
  let record: Record<string, string> | null;
  try {
    record = readKeychainRecord(exec);
  } catch (err) {
    // The message names the `security` command or a fixed reason; it never
    // carries stored values (see CORRUPT_MESSAGE).
    const reason = err instanceof Error ? err.message : String(err);
    warn(
      `[raven] Stored credentials were not loaded from the macOS login keychain. ${reason} ` +
        `Unlock the keychain, or check it with "node scripts/setup-credentials-mac.mjs --verify".`,
    );
    return;
  }
  if (!record) return;
  for (const [key, val] of Object.entries(record)) {
    if (val !== "" && KEYCHAIN_KEY_PATTERN.test(key) && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

/** Minimal execFileSync shape so tests can inject a fake PowerShell. */
export type DpapiExec = (
  cmd: string,
  args: string[],
  opts: { encoding: "utf-8"; timeout: number; stdio: StdioOptions; input?: string; windowsHide?: boolean },
) => string;

/** Marks a value PowerShell could not decrypt; cannot collide with a KEY=value line. */
const DPAPI_FAILED_PREFIX = "!failed=";

export class DpapiReadError extends Error {
  constructor(readonly failedKeys: string[] = []) {
    super("The DPAPI credential store is unreadable, corrupt, or belongs to another Windows account.");
    this.name = "DpapiReadError";
  }
}

/**
 * The loader can use readable entries while reporting failed keys. Editors
 * require the complete record before saving, so they cannot discard secrets.
 */
function readDpapiValues(dpapiPath: string, exec: DpapiExec): { record: Record<string, string>; failed: string[] } {
  // PowerShell: read JSON, decrypt each SecureString value, emit one
  // KEY=<base64 of the UTF-8 value> line per setting. Windows PowerShell 5.1
  // writes redirected output in the OEM code page, so a non-ASCII value sent
  // as plain text would be decoded wrongly here; base64 is ASCII-only.
  // Using -EncodedCommand avoids quoting issues with special characters in the path.
  const psScript = `
$file = '${dpapiPath.replace(/'/g, "''")}';
try { $data = Get-Content $file -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop } catch { exit 1 };
if ($data -isnot [System.Management.Automation.PSCustomObject]) { exit 1 };
foreach ($prop in $data.PSObject.Properties) {
  try {
    if ($prop.Value -isnot [string]) { throw 'Invalid encrypted value' };
    $sec  = ConvertTo-SecureString $prop.Value -ErrorAction Stop;
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec);
    try { $val = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr); $sec.Dispose() };
    Write-Output "$($prop.Name)=$([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($val)))";
  } catch { Write-Output "${DPAPI_FAILED_PREFIX}$($prop.Name)"; }
}`.trim();

  const encoded = Buffer.from(psScript, "utf16le").toString("base64");
  const output = exec("powershell.exe", ["-NonInteractive", "-NoProfile", "-EncodedCommand", encoded], {
      encoding: "utf-8",
      timeout: 10_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });

  const record: Record<string, string> = {};
  const failed: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith(DPAPI_FAILED_PREFIX)) {
      failed.push(line.slice(DPAPI_FAILED_PREFIX.length).trim());
      continue;
    }
    const eq = line.indexOf("=");
    const key = eq > 0 ? line.slice(0, eq) : "";
    if (!KEYCHAIN_KEY_PATTERN.test(key)) {
      failed.push("[invalid setting name]");
      continue;
    }
    const val = Buffer.from(line.slice(eq + 1).trim(), "base64").toString("utf-8");
    record[key] = val;
  }
  return { record, failed };
}

/** Read a complete DPAPI record without changing process.env; never treat corruption as an empty store. */
export function readDpapiRecord(
  exec: DpapiExec = execFileSync,
  path = join(homedir(), ".raven", ".env.dpapi"),
): Record<string, string> | null {
  if (!existsSync(path)) return null;
  let result: ReturnType<typeof readDpapiValues>;
  try { result = readDpapiValues(path, exec); }
  catch { throw new DpapiReadError(); }
  if (result.failed.length) throw new DpapiReadError(result.failed);
  return result.record;
}

/** Encrypt values over stdin and atomically replace the user-only DPAPI file. */
export function writeDpapiRecord(
  record: Record<string, string>,
  exec: DpapiExec = execFileSync,
  path = join(homedir(), ".raven", ".env.dpapi"),
): void {
  withCredentialLock(`${path}.lock`, () => writeDpapiRecordUnlocked(record, exec, path));
}

/** Reread, validate and update a DPAPI record without an intervening write or clear. */
export function updateDpapiRecord(
  update: (current: Record<string, string>) => Record<string, string>,
  exec: DpapiExec = execFileSync,
  path = join(homedir(), ".raven", ".env.dpapi"),
): void {
  withCredentialLock(`${path}.lock`, () => {
    const record = update(readDpapiRecord(exec, path) ?? {});
    writeDpapiRecordUnlocked(record, exec, path);
  });
}

/** Clear DPAPI storage under the same lock as updates and whole-record writes. */
export function clearDpapiRecord(path = join(homedir(), ".raven", ".env.dpapi")): boolean {
  return withCredentialLock(`${path}.lock`, () => {
    if (!existsSync(path)) return false;
    unlinkSync(path);
    return true;
  });
}

function writeDpapiRecordUnlocked(record: Record<string, string>, exec: DpapiExec, path: string): void {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Security
$path = '${path.replace(/'/g, "''")}'
$temporary = $null
try {
  $record = [Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($record -isnot [pscustomobject]) { throw 'Invalid credential record.' }
  $encrypted = @{}
  foreach ($property in $record.PSObject.Properties) {
    if ($property.Value -isnot [string]) { throw 'Invalid credential value.' }
    $bytes = [Text.Encoding]::Unicode.GetBytes($property.Value)
    try {
      $protected = [Security.Cryptography.ProtectedData]::Protect(
        $bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
      $encrypted[$property.Name] = [BitConverter]::ToString($protected).Replace('-', '').ToLowerInvariant()
    }
    finally { [Array]::Clear($bytes, 0, $bytes.Length) }
  }
  $directory = Split-Path $path
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  $temporary = Join-Path $directory ([guid]::NewGuid().ToString() + '.tmp')
  $encrypted | ConvertTo-Json | Set-Content -LiteralPath $temporary -Encoding UTF8
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  & icacls.exe $temporary '/inheritance:r' '/grant:r' "*$($sid):(F)" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Cannot restrict credential permissions.' }
  foreach ($rule in (Get-Acl -LiteralPath $temporary).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.IdentityReference.Value -ne $sid) {
      & icacls.exe $temporary '/remove' "*$($rule.IdentityReference.Value)" | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'Cannot restrict credential permissions.' }
    }
  }
  if (Test-Path -LiteralPath $path) { [IO.File]::Replace($temporary, $path, [NullString]::Value) }
  else { [IO.File]::Move($temporary, $path) }
}
catch { [Console]::Error.WriteLine('Raven DPAPI credential storage failed.'); exit 1 }
finally {
  if ($temporary -and (Test-Path -LiteralPath $temporary)) { Remove-Item -LiteralPath $temporary -Force }
}`;
  exec("powershell.exe", ["-NonInteractive", "-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    encoding: "utf-8", timeout: 30_000, input: JSON.stringify(record), windowsHide: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
}

/** Load readable DPAPI entries, warning about failures without hiding valid settings. */
export function loadDpapi(
  options: { path?: string; exec?: DpapiExec; warn?: WarnFn } = {},
): void {
  const dpapiPath = options.path ?? join(homedir(), ".raven", ".env.dpapi");
  const warn = options.warn ?? defaultWarn;
  if (!existsSync(dpapiPath)) return;
  const verifyHint = 'Check it with "powershell -ExecutionPolicy Bypass -File scripts\\setup-credentials.ps1 -Verify".';
  let result: ReturnType<typeof readDpapiValues>;
  try { result = readDpapiValues(dpapiPath, options.exec ?? execFileSync); }
  catch {
    warn(
      `[raven] Stored credentials were not loaded: ${dpapiPath} could not be read or decrypted ` +
        `(the file is empty or damaged, or PowerShell failed or is unavailable). ${verifyHint}`,
    );
    return;
  }
  const { record, failed } = result;
  for (const [key, value] of Object.entries(record)) {
    if (value !== "" && !(key in process.env)) process.env[key] = value;
  }
  if (failed.length > 0) {
    warn(
      `[raven] ${failed.length} stored value(s) in ${dpapiPath} could not be decrypted ` +
        `(${failed.join(", ")}). The file was probably created by another Windows user or on ` +
        `another machine; run the setup script again. ${verifyHint}`,
    );
  }
}
