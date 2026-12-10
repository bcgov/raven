// Pure helpers for setup-credentials-mac.mjs, split out for unit testing
// (same pattern as gen-inventory.lib.mjs).

/** Mask a secret for display: first/last two chars, or **** when short. */
export function mask(value) {
  if (value.length <= 4) return "****";
  return value.slice(0, 2) + "*".repeat(value.length - 4) + value.slice(-2);
}

/**
 * Defaults offered at each prompt (kept when the answer is blank). Existing
 * keychain values win over values read from a plain-text .env file. Every
 * value already in the keychain is kept, prompted or not.
 */
export function seedDefaults(promptedKeys, envValues, keychainValues) {
  const defaults = {};
  for (const key of promptedKeys) {
    if (envValues[key] && !hasLineBreak(envValues[key])) defaults[key] = envValues[key];
  }
  return { ...defaults, ...keychainValues };
}

/** Setting names are environment-variable names (same rule as KEYCHAIN_KEY_PATTERN). */
export const KEY_PATTERN = /^[A-Z][A-Z0-9_]*$/;

/** Names whose value is a secret. setup-credentials.ps1 uses the same pattern. */
export const SENSITIVE_PATTERN = /PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|_PAT$|_KEY$|FEDAUTH|RTFA/;

/**
 * True when a value contains a line break. Such a value is never stored: the
 * Windows store is read back one line per setting, so it would be cut short
 * there, and no RAVEN setting needs one. Both setup scripts refuse it.
 */
export function hasLineBreak(value) {
  return /[\r\n]/.test(value);
}

/** True when a setting's value should not be echoed while it is typed. */
export function isSensitiveName(name) {
  return SENSITIVE_PATTERN.test(name);
}

/**
 * Add the settings of a plain-text .env file to a keychain record, for the
 * one-time move away from that file. Values already in the record win. Keys
 * in `skip` (for example, values an unquoted '#' cut short) are left out, as
 * are empty values, values that contain a line break (`multiline`), and names
 * that are not valid setting names.
 *
 * Returns the names in each group so the caller can report them; values are
 * never returned separately from the record.
 */
export function mergeEnvFile(record, envValues, skip = []) {
  const merged = { ...record };
  const result = { record: merged, imported: [], alreadyStored: [], skipped: [], invalid: [], multiline: [] };
  for (const [key, value] of Object.entries(envValues)) {
    if (!KEY_PATTERN.test(key)) result.invalid.push(key);
    else if (skip.includes(key)) result.skipped.push(key);
    else if (!value) continue;
    else if (hasLineBreak(value)) result.multiline.push(key);
    else if (key in merged) result.alreadyStored.push(key);
    else {
      merged[key] = value;
      result.imported.push(key);
    }
  }
  return result;
}

/**
 * Settings of a plain-text file whose value is not the one that ended up
 * stored: never imported (for example, it contains a line break), or
 * different from a value that was already stored and therefore won. Names in
 * `answered` are left out: the user typed a value or :clear at that prompt,
 * so the answer stands. Returns names only.
 */
export function unresolvedKeys(envValues, record, answered = []) {
  return Object.entries(envValues)
    .filter(([key, value]) => KEY_PATTERN.test(key) && value && !answered.includes(key) && record[key] !== value)
    .map(([key]) => key);
}

/**
 * What to tell the user after moving a plain-text file into the keychain.
 * The file may only be deleted when everything in it was stored: a value an
 * unquoted '#' cut short exists in full only in the file, and a setting that
 * was already stored may differ from the file's value.
 *
 * `complete` is true when deleting the file loses nothing. The exit code is
 * 1 when a value was skipped, so a wrapper notices the import was partial.
 */
export function importOutcome(truncatedKeys, alreadyStored = []) {
  const pending = [...truncatedKeys, ...alreadyStored.filter((key) => !truncatedKeys.includes(key))];
  return { complete: pending.length === 0, pending, exitCode: truncatedKeys.length > 0 ? 1 : 0 };
}

/**
 * Parse the command line into one action. Throws on unknown or malformed
 * arguments so a typo never falls through to the interactive prompts.
 */
export function parseArgs(argv) {
  const [flag, value, ...rest] = argv;
  if (flag === undefined) return { action: "setup" };
  if (flag === "--help" || flag === "-h") return { action: "help" };
  if (flag === "--verify" && value === undefined) return { action: "verify" };
  if (flag === "--clear" && value === undefined) return { action: "clear" };
  if (flag === "--import-env" && rest.length === 0) return { action: "import", path: value };
  if ((flag === "--set" || flag === "--unset") && value !== undefined && rest.length === 0) {
    if (!KEY_PATTERN.test(value)) {
      throw new Error(`"${value}" is not a valid setting name (expected UPPER_SNAKE_CASE).`);
    }
    return { action: flag === "--set" ? "set" : "unset", key: value };
  }
  throw new Error(`Unrecognized arguments: ${argv.join(" ")}`);
}

/**
 * Normalize one prompt answer before it is stored. Sensitive answers
 * (passwords, tokens) are kept verbatim — leading/trailing whitespace can be
 * part of the real secret — except for a trailing "\r" that some terminals
 * leave on the line; readline's `question` callback already strips the
 * newline itself. Non-sensitive answers are trimmed as before.
 */
export function normalizeAnswer(answer, { sensitive = false } = {}) {
  if (sensitive) {
    return answer.endsWith("\r") ? answer.slice(0, -1) : answer;
  }
  return answer.trim();
}

/**
 * Apply one prompt answer to the record. Returns false when the answer was
 * refused because it contains a line break (the record is left as it was).
 */
export function applyAnswer(record, name, answer) {
  if (answer === ":clear") delete record[name];
  else if (answer && hasLineBreak(answer)) return false;
  else if (answer) record[name] = answer;
  return true;
}

/**
 * Validation errors for dependent credential settings, checked after every
 * prompt has resolved so kept values are covered as well as newly typed ones.
 */
export function validateRecord(record) {
  const errors = [];
  if (record.GITHUB_TOKEN && !record.GITHUB_REPOSITORY_ALLOWLIST) {
    errors.push("GITHUB_REPOSITORY_ALLOWLIST is required when configuring GITHUB_TOKEN.");
  }
  if (record.JARVIS_TOKEN && !record.JARVIS_BASE_URL?.trim()) {
    errors.push("JARVIS_BASE_URL is required when configuring JARVIS_TOKEN.");
  }
  if (record.ADO_PAT && !record.ADO_BASE_URL?.trim()) {
    errors.push("ADO_BASE_URL is required when configuring ADO_PAT.");
  }
  if (record.SONARQUBE_TOKEN && !record.SONARQUBE_URL?.trim()) {
    errors.push("SONARQUBE_URL is required when configuring SONARQUBE_TOKEN.");
  }
  return errors;
}

/**
 * The interactive prompts, in order: [setting name, prompt text, sensitive].
 * scripts/setup-credentials.ps1 asks for the same settings in the same order
 * with the same sensitive flags; setup-credentials-parity.test.mjs fails when
 * the two drift apart. Prompt wording may differ per platform (paths).
 */
export const SECTIONS = [
  {
    header: "Atlassian (leave blank to skip)",
    fields: [
      ["ATLASSIAN_BASE_URL", "Atlassian base URL (e.g. https://apps.example.gov.bc.ca)", false],
      ["ATLASSIAN_EMAIL", "IDIR email (e.g. Jane.Smith@gov.bc.ca)", false],
      ["ATLASSIAN_PASSWORD", "IDIR password", true],
      ["SERVER_A_PASSWORD", "_A account password (leave blank to skip)", true],
    ],
  },
  {
    header: "Azure DevOps (leave blank to skip)",
    fields: [
      ["ADO_BASE_URL", "ADO HTTPS base URL (required with PAT; Cloud: https://dev.azure.com)", false],
      ["ADO_DEFAULT_COLLECTION", "ADO Cloud organization or Server collection (e.g. DefaultCollection)", false],
      ["ADO_PAT", "ADO Personal Access Token", true],
      ["ADO_DEFAULT_PROJECT", "ADO default project name (leave blank to skip)", false],
      ["ADO_API_VERSION", "ADO API version (optional; default 7.1)", false],
    ],
  },
  {
    header: "Jarvis API (leave blank to skip)",
    fields: [
      ["JARVIS_TOKEN", "Jarvis Authorization Token", true],
      ["JARVIS_BASE_URL", "Jarvis base URL (required with token; e.g. https://jarvis-api.example.gov.bc.ca)", false],
    ],
  },
  {
    header: "SonarQube (leave blank to skip)",
    fields: [
      ["SONARQUBE_URL", "SonarQube HTTPS base URL (required with token; Cloud: https://sonarcloud.io)", false],
      ["SONARQUBE_TOKEN", "SonarQube user token", true],
      ["SONAR_SCANNER_BIN", "SonarQube scanner binary path (optional when sonar-scanner is on PATH)", false],
    ],
  },
  {
    header: "RFC Buddy (leave blank to skip)",
    fields: [
      ["RFCBUDDY_URL", "RFC Buddy base URL (e.g. https://rfcbuddy.example.com/api/v1/)", false],
      ["RFCBUDDY_PAT", "RFC Buddy Personal Access Token (PAT)", true],
    ],
  },
  {
    header: "Artifactory (leave blank to skip)",
    fields: [
      ["ARTIFACTORY_URL", "Internal Artifactory HTTPS base URL", false],
      ["ARTIFACTORY_EMAIL", "Artifactory IDIR email", false],
      ["ARTIFACTORY_PASSWORD", "Artifactory IDIR password", true],
    ],
  },
  {
    header: "Jenkins (leave blank to skip; API token is recommended for writes)",
    fields: [
      ["JENKINS_URL", "Jenkins HTTPS base URL (e.g. https://jenkins.example.gov.bc.ca/jenkins)", false],
      ["JENKINS_USER", "Jenkins username", false],
      ["JENKINS_TOKEN", "Jenkins API token", true],
      ["JENKINS_PASSWORD", "Jenkins password (leave blank when using an API token)", true],
    ],
  },
  {
    header: "GitHub (leave blank to skip)",
    note: "Required token scopes: security_events, issues, pull_requests, contents, metadata",
    fields: [
      ["GITHUB_TOKEN", "GitHub Personal Access Token (PAT)", true],
      ["GITHUB_API_URL", "GitHub API URL (default: https://api.github.com)", false],
      ["GITHUB_REPOSITORY_ALLOWLIST", "GitHub repository allow-list (comma-separated, e.g. octo-org/example-repo,octo-org/*)", false],
      ["GITHUB_ENABLE_AUTOFIX", "Enable GitHub autofix tools? (true/false; default false)", false],
      ["GITHUB_ENABLE_MERGE", "Enable GitHub PR merge tool? (true/false; default false)", false],
      ["GITHUB_TIMEOUT_MS", "GitHub request timeout in ms (default 30000)", false],
    ],
  },
  {
    header: "SSH key authentication for server tools (leave blank to use the _A password everywhere)",
    fields: [
      ["SSH_KEY_PATH", "Private key path (e.g. /Users/you/.ssh/id_ed25519)", false],
      ["SSH_KEY_HOSTS", "Hosts that accept the key (comma-separated, or * for all)", false],
      ["SSH_KEY_PASSPHRASE", "Key passphrase (leave blank if the key has none)", true],
    ],
  },
  {
    header: "Email alerts from the server dashboard (leave blank to skip)",
    fields: [
      ["SMTP_HOST", "SMTP relay host", false],
      ["SMTP_PORT", "SMTP port (default 25)", false],
      ["SMTP_FROM", "From address for alerts", false],
      ["SMTP_USER", "SMTP username (leave blank for an unauthenticated relay)", false],
      ["SMTP_PASSWORD", "SMTP password", true],
    ],
  },
];
