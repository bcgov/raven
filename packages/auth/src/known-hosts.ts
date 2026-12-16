/**
 * SSH host key verification against `~/.ssh/known_hosts` (RSEC-006).
 *
 * Both SSH clients in this repository previously set `hostVerifier: () => true`,
 * accepting whatever key a host presented. They then sent the operator's SSH
 * credential and piped the sudo password over stdin, so an on-path attacker who
 * could answer for the target address captured both.
 *
 * The original code documented this as a deliberate choice treating the VPN
 * tunnel as the trust boundary. That is a defensible position, but it was
 * implicit, duplicated across two packages, and impossible to audit. It is now
 * a single explicit opt-in: set `RAVEN_SSH_INSECURE_HOST_KEYS=true`.
 *
 * Lives in `@nrs/auth` rather than in either MCP package so the two clients
 * cannot drift apart again — drift between their two copies of this logic is
 * what produced separate findings for one defect.
 */
import { createHmac } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadEnvVar } from "./load-env.js";

/** Environment flag that restores the previous accept-anything behavior. */
export const INSECURE_HOST_KEYS_ENV = "RAVEN_SSH_INSECURE_HOST_KEYS";

/** Hosts already warned about, so an insecure-mode run logs once per host. */
const warned = new Set<string>();

/** One parsed known_hosts entry. */
export interface KnownHostsEntry {
  /** OpenSSH line marker. `revoked` keys must never be accepted. */
  marker: "none" | "revoked" | "cert-authority";
  /** Literal host patterns, empty when the entry is hashed. */
  hosts: string[];
  /** Base64 salt for a `|1|` hashed entry, else null. */
  hashSalt: string | null;
  /** Base64 HMAC-SHA1 of the hostname for a hashed entry, else null. */
  hashValue: string | null;
  /** Public key type; RSA signature algorithms share the ssh-rsa key type. */
  keyType: string;
  /** Base64 public key blob, as ssh2 presents it. */
  key: string;
}

/**
 * Parse the contents of a known_hosts file.
 *
 * Understands plain comma-separated host lists and the `|1|salt|hash` hashed
 * form written by `HashKnownHosts yes`.
 *
 * Marker lines are retained and tagged, not skipped. `@revoked` has to survive
 * parsing so {@link verifyHostKey} can enforce it — sshd(8) is explicit that
 * such a key "must not ever be accepted". `@cert-authority` also survives
 * parsing, but is deliberately not honoured for authorization, because
 * trusting a CA would silently widen trust to anything it signs. An unknown
 * marker causes the line to be ignored rather than guessed at.
 *
 * @param contents - Raw file contents.
 * @returns Parsed entries, ignoring comments and unparseable lines.
 */
export function parseKnownHosts(contents: string): KnownHostsEntry[] {
  const entries: KnownHostsEntry[] = [];
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const marked = takeMarker(line.split(/\s+/));
    if (!marked || marked.rest.length < 3) continue;
    const [hostField, keyType, keyB64] = marked.rest as [string, string, string];

    const hosts = parseHostField(hostField);
    if (!hosts) continue;
    entries.push({ marker: marked.marker, ...hosts, keyType, key: keyB64 });
  }
  return entries;
}

/**
 * Split a leading OpenSSH marker off a line's fields.
 *
 * `@revoked` is retained so it can be enforced; `@cert-authority` is retained
 * so it can be ignored deliberately rather than silently widening trust. An
 * unknown marker makes the whole line unparseable rather than guessed at.
 *
 * @param parts - Whitespace-split fields of one known_hosts line.
 * @returns The marker and the remaining fields, or null for an unknown marker.
 */
function takeMarker(parts: string[]): { marker: KnownHostsEntry["marker"]; rest: string[] } | null {
  const first = parts[0];
  if (!first?.startsWith("@")) return { marker: "none", rest: parts };
  if (first === "@revoked") return { marker: "revoked", rest: parts.slice(1) };
  if (first === "@cert-authority") return { marker: "cert-authority", rest: parts.slice(1) };
  return null;
}

/**
 * Parse a host field into literal patterns or the `|1|salt|hash` hashed form.
 *
 * @param field - The first non-marker field of a known_hosts line.
 * @returns Host-matching data for the entry, or null when a hashed field is malformed.
 */
function parseHostField(
  field: string,
): Pick<KnownHostsEntry, "hosts" | "hashSalt" | "hashValue"> | null {
  if (!field.startsWith("|1|")) {
    return { hosts: field.split(",").map((h) => h.toLowerCase()), hashSalt: null, hashValue: null };
  }
  // Format: "" | "1" | salt | hash
  const segments = field.split("|");
  if (segments.length !== 4) return null;
  return { hosts: [], hashSalt: segments[2], hashValue: segments[3] };
}

/**
 * Test whether an entry covers a hostname.
 *
 * @param entry - Parsed known_hosts entry.
 * @param host - Hostname or address being contacted.
 * @returns True when the entry names this host.
 */
function entryMatchesHost(entry: KnownHostsEntry, host: string): boolean {
  const target = host.toLowerCase();

  if (entry.hashSalt && entry.hashValue) {
    const mac = createHmac("sha1", Buffer.from(entry.hashSalt, "base64"));
    mac.update(target);
    return mac.digest("base64") === entry.hashValue;
  }

  // OpenSSH host fields are comma-separated patterns supporting * and ?, with
  // a leading ! negating. `@revoked * ssh-rsa ...` is the documented way to
  // revoke a key everywhere, so wildcards cannot be treated as literals.
  let matched = false;
  for (const pattern of entry.hosts) {
    const negated = pattern.startsWith("!");
    const body = negated ? pattern.slice(1) : pattern;
    if (!hostPatternMatches(body, target)) continue;
    if (negated) return false; // an explicit negation wins outright
    matched = true;
  }
  return matched;
}

/**
 * Match one OpenSSH host pattern against a hostname.
 *
 * @param pattern - Pattern from a known_hosts host field, without any leading `!`.
 * @param host - Lowercased hostname being contacted.
 * @returns True when the pattern covers the host.
 */
function hostPatternMatches(pattern: string, host: string): boolean {
  if (!pattern.includes("*") && !pattern.includes("?")) {
    // Plain entries may carry a bracketed non-default port, e.g. [host]:2222.
    return pattern === host || pattern === `[${host}]:22`;
  }
  const rx = new RegExp(
    "^" + pattern.replaceAll(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll(/\*/g, ".*").replaceAll(/\?/g, ".") + "$",
  );
  return rx.test(host);
}

/**
 * Resolve the known_hosts path, honouring an override for tests.
 *
 * @returns Absolute path to the known_hosts file to consult.
 */
export function knownHostsPath(): string {
  return loadEnvVar("RAVEN_KNOWN_HOSTS_PATH") ?? join(homedir(), ".ssh", "known_hosts");
}

/**
 * Prefer pinned host key types within the SSH library's enabled defaults.
 *
 * Negotiation happens before hostVerifier: preferring an unpinned Ed25519 key
 * can reject a server whose RSA key is already trusted. Reorder only the
 * caller's enabled algorithms, retaining their relative preference within
 * each group. Never add an algorithm merely because known_hosts contains it.
 * The verifier still checks the actual key bytes and revocations afterwards.
 *
 * @param host - Hostname or address being contacted.
 * @param defaults - The installed SSH library's enabled host key algorithms.
 * @param contents - Optional known_hosts contents for tests; null means absent.
 * @returns The same algorithms, with trusted key types first.
 */
export function preferKnownHostKeyAlgorithms<Algorithm extends string>(
  host: string,
  defaults: readonly Algorithm[],
  contents?: string | null,
): Algorithm[] {
  if (loadEnvVar(INSECURE_HOST_KEYS_ENV) === "true") return [...defaults];
  if (contents === undefined) {
    const path = knownHostsPath();
    contents = existsSync(path) ? readFileSync(path, "utf8") : null;
  }
  if (contents === null) return [...defaults];

  const entries = parseKnownHosts(contents).filter((entry) => entryMatchesHost(entry, host));
  const revoked = new Set(entries.filter((entry) => entry.marker === "revoked").map((entry) => entry.key));
  const trustedTypes = new Set(entries
    .filter((entry) => entry.marker === "none" && !revoked.has(entry.key))
    .map((entry) => entry.keyType));
  const isTrusted = (algorithm: Algorithm): boolean => trustedTypes.has(
    algorithm === "rsa-sha2-512" || algorithm === "rsa-sha2-256" ? "ssh-rsa" : algorithm,
  );
  return [...defaults.filter(isTrusted), ...defaults.filter((algorithm) => !isTrusted(algorithm))];
}

/** Outcome of a host key check. */
export type HostKeyVerdict =
  | { ok: true; reason: "insecure-opt-in" | "matched" }
  | { ok: false; reason: "no-known-hosts-file" | "host-not-found" | "key-mismatch" | "revoked"; message: string };

/**
 * Verify a presented host key for a host.
 *
 * @param host - Hostname or address being contacted.
 * @param key - Public key blob exactly as ssh2 supplies it to `hostVerifier`.
 * @param contents - known_hosts contents, or null when the file is absent.
 * @returns A verdict describing whether the connection may proceed and why.
 */
export function verifyHostKey(
  host: string,
  key: Buffer,
  contents: string | null,
): HostKeyVerdict {
  if (contents === null) {
    return {
      ok: false,
      reason: "no-known-hosts-file",
      message:
        `No known_hosts file at ${knownHostsPath()}, so the identity of "${host}" cannot be ` +
        `verified. Connect once with the ssh client to record the key, or set ` +
        `${INSECURE_HOST_KEYS_ENV}=true in the RAVEN credential store to accept any key (previous behavior).`,
    };
  }

  const presented = key.toString("base64");
  const all = parseKnownHosts(contents).filter((e) => entryMatchesHost(e, host));

  // Revocation is checked first and independently. Per sshd(8) a @revoked key
  // "must not ever be accepted", so a stale positive entry elsewhere in the
  // file must not be able to authorize it.
  if (all.some((e) => e.marker === "revoked" && e.key === presented)) {
    return {
      ok: false,
      reason: "revoked",
      message:
        `The host key presented by "${host}" is marked @revoked in ${knownHostsPath()}. ` +
        `A revoked key is never acceptable. Do not set ${INSECURE_HOST_KEYS_ENV} to bypass ` +
        `this — obtain the current key from the server owner.`,
    };
  }

  // Only unmarked entries can authorize a key. @cert-authority is deliberately
  // not honoured: trusting a CA would silently widen trust to anything it signs.
  const entries = all.filter((e) => e.marker === "none");

  if (entries.length === 0) {
    return {
      ok: false,
      reason: "host-not-found",
      message:
        `"${host}" is not present in ${knownHostsPath()}. Connect once with the ssh client to ` +
        `record its key, or set ${INSECURE_HOST_KEYS_ENV}=true in the RAVEN credential store to accept any ` +
        `key (previous behavior).`,
    };
  }

  if (entries.some((e) => e.key === presented)) {
    return { ok: true, reason: "matched" };
  }

  return {
    ok: false,
    reason: "key-mismatch",
    message:
      `HOST KEY MISMATCH for "${host}". The key it presented does not match the one recorded in ` +
      `${knownHostsPath()}. This is what an interception attempt looks like. Do not set ` +
      `${INSECURE_HOST_KEYS_ENV} to work around it — confirm the change with the server owner ` +
      `first, then update known_hosts.`,
  };
}

/**
 * Build an ssh2 `hostVerifier` for a host.
 *
 * Returns a synchronous predicate, matching the signature both SSH clients
 * already use. On rejection the reason is written to stderr, because a bare
 * `false` surfaces to the caller as an unexplained handshake failure.
 *
 * @param host - Hostname or address being contacted.
 * @returns Predicate suitable for ssh2's `hostVerifier` option.
 */
export function createHostVerifier(host: string): (key: Buffer) => boolean {
  return (key: Buffer): boolean => {
    if (loadEnvVar(INSECURE_HOST_KEYS_ENV) === "true") {
      if (!warned.has(host)) {
        warned.add(host);
        process.stderr.write(
          `[raven] ${INSECURE_HOST_KEYS_ENV}=true — accepting any SSH host key for "${host}". ` +
          `Credentials sent over this connection can be captured by an on-path attacker.\n`,
        );
      }
      return true;
    }

    const path = knownHostsPath();
    const contents = existsSync(path) ? readFileSync(path, "utf8") : null;
    const verdict = verifyHostKey(host, key, contents);
    if (!verdict.ok) {
      process.stderr.write(`[raven] SSH host key rejected: ${verdict.message}\n`);
      return false;
    }
    return true;
  };
}
