import { applyAnswer, hasLineBreak, normalizeAnswer, seedDefaults } from "./setup-credentials-mac.lib.mjs";

const field = (key, secret = false, required = true, url = false, extra = {}) =>
  ({ key, secret, required, url, ...extra });

export const groups = {
  atlassian: [
    field("ATLASSIAN_BASE_URL", false, true, true),
    field("ATLASSIAN_EMAIL", false, false, false, { requiredWith: ["ATLASSIAN_PASSWORD"] }),
    field("ATLASSIAN_PASSWORD", true, false, false, { requiredWith: ["ATLASSIAN_EMAIL"] }),
  ],
  ssh: [
    field("SERVER_A_PASSWORD", true, false),
    field("SSH_KEY_PATH", false, false),
    field("SSH_KEY_HOSTS", false, false),
    field("SSH_KEY_PASSPHRASE", true, false),
  ],
  smtp: [
    field("SMTP_HOST", false, false), field("SMTP_PORT", false, false),
    field("SMTP_FROM", false, false), field("SMTP_USER", false, false),
    field("SMTP_PASSWORD", true, false),
  ],
  ado: [
    field("ADO_BASE_URL", false, true, true, { requiredWith: ["ADO_PAT"] }),
    field("ADO_DEFAULT_COLLECTION", false, false),
    field("ADO_PAT", true), field("ADO_DEFAULT_PROJECT", false, false),
    field("ADO_API_VERSION", false, false, false, { hint: "default 7.1" }),
  ],
  jarvis: [
    field("JARVIS_BASE_URL", false, true, true, { requiredWith: ["JARVIS_TOKEN"] }),
    field("JARVIS_TOKEN", true),
  ],
  sonar: [
    field("SONARQUBE_URL", false, true, true, { requiredWith: ["SONARQUBE_TOKEN"] }),
    field("SONARQUBE_TOKEN", true),
    field("SONAR_SCANNER_BIN", false, false, false, { hint: "default sonar-scanner on PATH" }),
  ],
  rfcbuddy: [
    field("RFCBUDDY_URL", false, true, true, { requiredWith: ["RFCBUDDY_PAT"] }),
    field("RFCBUDDY_PAT", true),
  ],
  artifactory: [
    field("ARTIFACTORY_URL", false, true, true,
      { requiredWith: ["ARTIFACTORY_EMAIL", "ARTIFACTORY_PASSWORD"] }),
    field("ARTIFACTORY_EMAIL", false, true, false,
      { requiredWith: ["ARTIFACTORY_URL", "ARTIFACTORY_PASSWORD"] }),
    field("ARTIFACTORY_PASSWORD", true, true, false,
      { requiredWith: ["ARTIFACTORY_URL", "ARTIFACTORY_EMAIL"] }),
  ],
  jenkins: [
    field("JENKINS_URL", false, true, true, { aliases: ["JENKINS_BASE_URL"] }),
    field("JENKINS_BASE_URL", false, false, true, { aliasFor: "JENKINS_URL" }),
    field("JENKINS_USER", false, false, false,
      { requiredWith: ["JENKINS_TOKEN", "JENKINS_API_TOKEN", "JENKINS_PASSWORD"] }),
    field("JENKINS_TOKEN", true, false, false,
      { aliases: ["JENKINS_API_TOKEN", "JENKINS_PASSWORD"], requiredWith: ["JENKINS_USER"] }),
    field("JENKINS_API_TOKEN", true, false, false, { aliasFor: "JENKINS_TOKEN" }),
    field("JENKINS_PASSWORD", true, false),
  ],
  github: [
    field("GITHUB_TOKEN", true),
    field("GITHUB_REPOSITORY_ALLOWLIST", false, true, false, { requiredWith: ["GITHUB_TOKEN"] }),
    field("GITHUB_API_URL", false, false, true, { hint: "default https://api.github.com" }),
    field("GITHUB_ENABLE_AUTOFIX", false, false, false, { boolean: true, hint: "true/false; default false" }),
    field("GITHUB_ENABLE_MERGE", false, false, false, { boolean: true, hint: "true/false; default false" }),
    field("GITHUB_TIMEOUT_MS", false, false, false, { positiveInteger: true, hint: "default 30000" }),
  ],
  sharepoint: [field("SHAREPOINT_URL", false, true, true)],
};

export const serverGroups = Object.fromEntries([
  ...["jira", "confluence", "bitbucket", "overview", "health", "assets", "bug-classifier"]
    .map((id) => [id, "atlassian"]),
  ["server-monitor", "ssh"], ["imis", "ssh"],
  ...["ado", "jarvis", "sonar", "rfcbuddy", "artifactory", "jenkins", "github", "sharepoint"]
    .map((id) => [id, id]),
]);

export const guidance = {
  atlassian: "Use the Jira/Confluence deployment URL. Email and password/token are optional for browser/SiteMinder authentication; supply both for dedicated authentication. https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/",
  ado: "Cloud: ADO_BASE_URL=https://dev.azure.com; ADO_DEFAULT_COLLECTION is the required organization. Server: use its HTTPS base URL and collection. Use a least-privilege PAT. https://learn.microsoft.com/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate",
  sonar: "Create a user token in your account security settings. Cloud verification may also require an organization in the client. https://docs.sonarsource.com/sonarqube-server/user-guide/managing-tokens",
  github: "Use a least-privilege token, authorize organization SSO, and specify a repository allow-list. Autofix and merge are optional, disabled by default. https://docs.github.com/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens",
  jarvis: "Obtain the API URL and an unexpired authorization token from the service owner. A 403 requires an access check, not repeated token entry.",
  rfcbuddy: "Obtain the API URL and PAT from the service owner. Search changes its baseline and is never an automatic setup probe.",
  jenkins: "URL alone uses browser/SiteMinder authentication. Dedicated authentication needs a username plus a token or password. Clearing one alias does not clear the others; token precedence is JENKINS_TOKEN, JENKINS_API_TOKEN, then JENKINS_PASSWORD. https://www.jenkins.io/doc/book/system-administration/authenticating-scripted-clients/",
  artifactory: "Use the HTTPS deployment URL and credentials supported by its authentication method; confirm them with the service owner.",
  ssh: "The account password is optional for SSH-key authentication or IMIS CSV mode. Verification needs an approved target and known host key; setup never guesses a host.",
  sharepoint: "Use your tenant URL. Complete browser authentication in the client; setup does not collect browser cookies.",
  smtp: "Optional server-dashboard email alerts. Use --set NAME to configure other dashboard settings.",
};

export class CredentialFlowError extends Error {
  constructor(code) { super(code); this.code = code; }
}

export function selection(servers) {
  const ids = [...new Set(servers)];
  if (!ids.length || ids.some((id) => !Object.hasOwn(serverGroups, id))) {
    throw new CredentialFlowError("invalid-selection");
  }
  return { servers: ids, groups: [...new Set(ids.map((id) => serverGroups[id]))] };
}

function effectiveKey(record, item) {
  return [item.key, ...(item.aliases ?? [])].find((key) => record[key]) ?? item.key;
}

function effectiveValue(record, item) {
  return record[effectiveKey(record, item)] || undefined;
}

function validServiceUrl(value, key) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return false;
    return key !== "ADO_BASE_URL" || url.hostname !== "dev.azure.com" || url.pathname === "/";
  } catch { return false; }
}

function requiresCloudOrganization(record, item) {
  if (item.key !== "ADO_DEFAULT_COLLECTION") return false;
  try { return new URL(record.ADO_BASE_URL).hostname === "dev.azure.com"; }
  catch { return false; }
}

function fieldError(record, item, optionalGroups) {
  const value = effectiveValue(record, item);
  const dependent = item.requiredWith?.some((key) => record[key]) || requiresCloudOrganization(record, item);
  if (value && hasLineBreak(value)) return "invalid-value";
  if ((!optionalGroups && item.required || dependent) && !value?.trim()) return "needs-credentials";
  if (!value) return null;
  if (item.url && !validServiceUrl(value, item.key)) return "invalid-url";
  if (item.boolean && !["true", "false"].includes(value)) return "invalid-value";
  if (item.positiveInteger && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)) {
    return "invalid-value";
  }
  return null;
}

export function validateFields(record, selectedGroups, { optionalGroups = false } = {}) {
  return selectedGroups.flatMap((id) => groups[id].flatMap((item) => {
    const code = fieldError(record, item, optionalGroups);
    return code ? [{ key: item.key, code }] : [];
  }));
}

function initialPromptKeys({ fields, initialErrors, cleared, activeGroups, allowed, optionalGroups, values }) {
  if (fields.length) return [...fields];
  const pending = initialErrors.filter((error) => !cleared.has(error.key)).map((error) => error.key);
  for (const id of activeGroups) {
    const fresh = !groups[id].some((item) => effectiveValue(values, item));
    const incomplete = initialErrors.some((error) => error.code === "needs-credentials" &&
      groups[id].some((item) => item.key === error.key));
    if (optionalGroups || fresh || incomplete) {
      pending.push(...groups[id].filter((item) => !item.aliasFor &&
        (optionalGroups || !effectiveValue(values, item))).map((item) => item.key));
    }
  }
  return pending.length ? pending : allowed.filter((item) => !item.aliasFor).map((item) => item.key);
}

function acknowledgeCredentialAnswer(key, answer, allowed, cleared, values) {
  if (answer === ":clear") cleared.add(key);
  else if (answer) {
    cleared.delete(key);
    for (const dependent of allowed.filter((candidate) => candidate.requiredWith?.includes(key) ||
      key === "ADO_BASE_URL" && requiresCloudOrganization(values, candidate))) {
      cleared.delete(dependent.key);
    }
  }
}

export async function editCredentials({ servers, fields = [], environment = {}, store, ask }) {
  const optionalGroups = !servers;
  const selected = servers ? selection(servers)
    : { servers: Object.keys(serverGroups), groups: Object.keys(groups) };
  const selectedFields = selected.groups.flatMap((id) => groups[id]);
  if (fields.some((key) => !selectedFields.some((item) => item.key === key))) {
    throw new CredentialFlowError("invalid-fields");
  }
  const activeGroups = fields.length ? selected.groups.filter((id) =>
    groups[id].some((item) => fields.includes(item.key))) : selected.groups;
  const allowed = activeGroups.flatMap((id) => groups[id]);
  const { stored, defaults } = store.read();
  const record = { ...stored };
  const effective = () => ({
    ...seedDefaults(allowed.map((item) => item.key), defaults, record), ...environment,
  });
  const errors = () => {
    const values = effective();
    const invalid = validateFields(values, activeGroups, { optionalGroups });
    const overridden = invalid.filter((error) => {
      const item = allowed.find((candidate) => candidate.key === error.key);
      return Object.hasOwn(environment, effectiveKey(values, item));
    });
    if (overridden.length) {
      store.notify?.(overridden);
      throw new CredentialFlowError("invalid-environment");
    }
    return invalid;
  };
  const cleared = new Set(allowed.filter((item) => stored[item.key] === "").map((item) => item.key));
  const initialErrors = errors();
  let pending = initialPromptKeys({
    fields, initialErrors, cleared, activeGroups, allowed, optionalGroups, values: effective(),
  });
  const prompted = new Set();
  do {
    for (const key of new Set(pending)) {
      const item = allowed.find((candidate) => candidate.key === key);
      if (!Object.hasOwn(record, key) && defaults[key]) record[key] = defaults[key];
      let answer;
      while (true) {
        answer = normalizeAnswer(await ask({
          ...item, required: item.required || requiresCloudOrganization(effective(), item),
        }), { sensitive: item.secret });
        if (applyAnswer(record, key, answer)) break;
        store.notify?.([{ key, code: "invalid-value" }]);
      }
      prompted.add(key);
      acknowledgeCredentialAnswer(key, answer, allowed, cleared, effective());
    }
    const invalid = errors().filter((error) =>
      !(error.code === "needs-credentials" && cleared.has(error.key)));
    pending = invalid.map((error) => error.key);
    if (pending.length) store.notify?.(invalid);
  } while (pending.length);
  const changed = [...prompted].filter((key) => record[key] !== stored[key]);
  if (changed.length) store.write(record, changed);
  return {
    schemaVersion: 1, status: "saved",
    groups: activeGroups.filter((id) => groups[id].some((item) =>
      changed.includes(item.key))),
  };
}
