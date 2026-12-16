import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CredentialFlowError, editCredentials, parseOptions, selection, setCredential, validateFields, verifyServers } from "./credential-flow.mjs";

const verificationSettings = {
  GITHUB_TOKEN: "synthetic", GITHUB_REPOSITORY_ALLOWLIST: "example/*",
  ADO_BASE_URL: "https://example.test/tfs", ADO_PAT: "synthetic",
  SONARQUBE_URL: "https://example.test", SONARQUBE_TOKEN: "synthetic",
  ARTIFACTORY_URL: "https://example.test", ARTIFACTORY_EMAIL: "synthetic", ARTIFACTORY_PASSWORD: "synthetic",
  JARVIS_BASE_URL: "https://example.test", JARVIS_TOKEN: "synthetic",
  RFCBUDDY_URL: "https://example.test", RFCBUDDY_PAT: "synthetic",
  JENKINS_URL: "https://example.test",
};

describe("scoped credential entry", () => {
  it.each([
    ["ado", "ADO_PAT", { ADO_BASE_URL: "https://example.test/tfs" }],
    ["github", "GITHUB_TOKEN", { GITHUB_REPOSITORY_ALLOWLIST: "example/*" }],
  ])("uses environment prerequisites during a scoped %s repair without storing them", async (server, field, environment) => {
    const prompts = [];
    let saved;
    let keys;
    await editCredentials({
      servers: [server], fields: [field], environment,
      store: {
        read: () => ({ stored: { [field]: "old" }, defaults: {} }),
        write: (record, changed) => { saved = record; keys = changed; },
      },
      ask: async ({ key }) => {
        prompts.push(key);
        if (key !== field) throw new Error("must not prompt an environment-provided prerequisite");
        return "corrected";
      },
    });
    expect(prompts).toEqual([field]);
    expect(saved).toEqual({ [field]: "corrected" });
    expect(keys).toEqual([field]);
  });

  it("stops on an invalid environment override instead of repeatedly prompting an unfixable stored value", async () => {
    const notices = [];
    await expect(editCredentials({
      servers: ["github"], fields: ["GITHUB_TOKEN"],
      environment: { GITHUB_REPOSITORY_ALLOWLIST: "" },
      store: {
        read: () => ({ stored: { GITHUB_REPOSITORY_ALLOWLIST: "example/*" }, defaults: {} }),
        write() { throw new Error("must not write"); },
        notify: (errors) => { notices.push(...errors); },
      },
      ask() { throw new Error("must not prompt"); },
    })).rejects.toThrow("invalid-environment");
    expect(notices).toEqual([{ key: "GITHUB_REPOSITORY_ALLOWLIST", code: "needs-credentials" }]);
  });

  it("repairs a stored Jenkins URL alias when the primary environment setting is empty", async () => {
    const prompts = [];
    let saved;
    await editCredentials({
      servers: ["jenkins"], fields: ["JENKINS_BASE_URL"],
      environment: { JENKINS_URL: "" },
      store: {
        read: () => ({ stored: { JENKINS_BASE_URL: "invalid" }, defaults: {} }),
        write: (record) => { saved = record; },
      },
      ask: async ({ key }) => { prompts.push(key); return "https://example.test"; },
    });
    expect(prompts).toEqual(["JENKINS_BASE_URL"]);
    expect(saved).toEqual({ JENKINS_BASE_URL: "https://example.test" });
  });

  it("rejects an invalid Jenkins alias supplied by the environment before prompting", async () => {
    await expect(editCredentials({
      servers: ["jenkins"], fields: ["JENKINS_BASE_URL"],
      environment: { JENKINS_URL: "", JENKINS_BASE_URL: "invalid" },
      store: {
        read: () => ({ stored: {}, defaults: {} }),
        write() { throw new Error("must not write"); },
      },
      ask() { throw new Error("must not prompt an environment-supplied invalid alias"); },
    })).rejects.toThrow("invalid-environment");
  });

  it.each(["ARTIFACTORY_URL", "ARTIFACTORY_EMAIL", "ARTIFACTORY_PASSWORD"])(
    "requires the other Artifactory settings when unscoped setup supplies only %s", (key) => {
      const values = {
        ARTIFACTORY_URL: "https://example.test", ARTIFACTORY_EMAIL: "synthetic",
        ARTIFACTORY_PASSWORD: "synthetic",
      };
      expect(validateFields({ [key]: values[key] }, ["artifactory"], { optionalGroups: true }))
        .toEqual(Object.keys(values).filter((other) => other !== key)
          .map((missing) => ({ key: missing, code: "needs-credentials" })));
      expect(validateFields({}, ["artifactory"], { optionalGroups: true })).toEqual([]);
    });

  it("re-prompts skipped Artifactory prerequisites after an unscoped password entry", async () => {
    const prompts = [];
    let saved;
    await editCredentials({
      store: {
        read: () => ({ stored: {}, defaults: {} }),
        write: (record) => { saved = record; },
      },
      ask: async ({ key }) => {
        prompts.push(key);
        const repeated = prompts.filter((prompt) => prompt === key).length > 1;
        if (key === "ARTIFACTORY_PASSWORD") return "synthetic";
        if (repeated && key === "ARTIFACTORY_URL") return "https://example.test";
        if (repeated && key === "ARTIFACTORY_EMAIL") return "synthetic";
        if (prompts.length > 100) throw new Error("unexpected repeated prompts");
        return "";
      },
    });
    expect(prompts.slice(-2)).toEqual(["ARTIFACTORY_URL", "ARTIFACTORY_EMAIL"]);
    expect(saved).toEqual({
      ARTIFACTORY_URL: "https://example.test", ARTIFACTORY_EMAIL: "synthetic", ARTIFACTORY_PASSWORD: "synthetic",
    });
  });

  it.each([undefined, ["JARVIS_TOKEN"]])("does not write unchanged selected settings with fields %j", async (fields) => {
    const stored = { JARVIS_BASE_URL: "https://example.test", JARVIS_TOKEN: "kept" };
    const result = await editCredentials({
      servers: ["jarvis"], fields,
      store: {
        read: () => ({ stored, defaults: {} }),
        write() { throw new Error("must not rewrite an unchanged store"); },
      },
      ask: async () => "",
    });
    expect(result.groups).toEqual([]);
    expect(stored.JARVIS_TOKEN).toBe("kept");
  });

  it("requires a Cloud organization without requiring a Server collection", () => {
    const credentials = { ADO_BASE_URL: "https://dev.azure.com", ADO_PAT: "synthetic" };
    expect(validateFields(credentials, ["ado"])).toEqual([
      { key: "ADO_DEFAULT_COLLECTION", code: "needs-credentials" },
    ]);
    expect(validateFields({ ...credentials, ADO_DEFAULT_COLLECTION: "example" }, ["ado"])).toEqual([]);
    expect(validateFields({ ...credentials, ADO_BASE_URL: "https://example.test/tfs" }, ["ado"])).toEqual([]);
  });

  it("labels the Cloud organization as required during initial setup", async () => {
    const prompts = [];
    await editCredentials({
      servers: ["ado"],
      store: { read: () => ({ stored: {}, defaults: {} }), write() {} },
      ask: async (item) => {
        prompts.push(item);
        return { ADO_BASE_URL: "https://dev.azure.com", ADO_DEFAULT_COLLECTION: "example", ADO_PAT: "synthetic" }[item.key] ?? "";
      },
    });
    expect(prompts.find((item) => item.key === "ADO_DEFAULT_COLLECTION").required).toBe(true);
  });

  it("reopens a cleared Cloud collection when changing from Server to Cloud", async () => {
    const prompts = [];
    let saved;
    await editCredentials({
      servers: ["ado"], fields: ["ADO_BASE_URL"],
      store: {
        read: () => ({ stored: { ADO_BASE_URL: "https://example.test/tfs", ADO_PAT: "synthetic",
          ADO_DEFAULT_COLLECTION: "" }, defaults: {} }),
        write: (record) => { saved = record; },
      },
      ask: async (item) => {
        prompts.push(item.key);
        if (prompts.length > 2) throw new Error("unexpected repeated Cloud repair");
        return item.key === "ADO_BASE_URL" ? "https://dev.azure.com" : "example";
      },
    });
    expect(prompts).toEqual(["ADO_BASE_URL", "ADO_DEFAULT_COLLECTION"]);
    expect(saved.ADO_DEFAULT_COLLECTION).toBe("example");
  });

  it("prompts only for missing selected fields and preserves unrelated credentials", async () => {
    const prompted = [];
    let saved;
    await editCredentials({
      servers: ["jarvis"],
      store: {
        read: () => ({ stored: { GITHUB_TOKEN: "synthetic-unrelated" }, defaults: {} }),
        write: (record) => { saved = record; },
      },
      ask: async ({ key }) => {
        prompted.push(key);
        return key === "JARVIS_BASE_URL" ? "https://example.test" : "synthetic-token";
      },
    });
    expect(prompted).toEqual(["JARVIS_BASE_URL", "JARVIS_TOKEN"]);
    expect(saved.GITHUB_TOKEN).toBe("synthetic-unrelated");
    expect(validateFields(saved, ["jarvis"])).toEqual([]);
  });

  it("repairs only the URL, retaining the token and re-asking only an invalid field", async () => {
    const prompts = [];
    const answers = ["not a URL", "https://example.test"];
    let saved;
    await editCredentials({
      servers: ["jarvis"], fields: ["JARVIS_BASE_URL"],
      store: {
        read: () => ({ stored: { JARVIS_TOKEN: "synthetic", JARVIS_BASE_URL: "https://old.example.test" }, defaults: {} }),
        write: (record) => { saved = record; },
      },
      ask: async ({ key }) => { prompts.push(key); return answers.shift(); },
    });

    expect(prompts).toEqual(["JARVIS_BASE_URL", "JARVIS_BASE_URL"]);
    expect(saved.JARVIS_TOKEN).toBe("synthetic");
  });

    it("offers optional settings during initial selected setup and retains them on token-only repair", async () => {
      const prompts = [];
      let stored = { EXTRA: "kept" };
      const store = { read: () => ({ stored, defaults: {} }), write: (record) => { stored = record; } };
      await editCredentials({
        servers: ["github"], store,
        ask: async (item) => {
          prompts.push(item);
          return {
            GITHUB_TOKEN: "synthetic", GITHUB_REPOSITORY_ALLOWLIST: "example/*",
            GITHUB_ENABLE_AUTOFIX: "true", GITHUB_TIMEOUT_MS: "12000",
          }[item.key] ?? "";
        },
      });
      expect(prompts.filter((item) => !item.required).map((item) => item.key))
        .toEqual(["GITHUB_API_URL", "GITHUB_ENABLE_AUTOFIX", "GITHUB_ENABLE_MERGE", "GITHUB_TIMEOUT_MS"]);
      expect(stored.EXTRA).toBe("kept");
      const repaired = [];
      await editCredentials({
        servers: ["github"], fields: ["GITHUB_TOKEN"], store,
        ask: async ({ key }) => { repaired.push(key); return "corrected"; },
      });
      expect(repaired).toEqual(["GITHUB_TOKEN"]);
      expect(stored.GITHUB_ENABLE_AUTOFIX).toBe("true");
      expect(stored.GITHUB_TIMEOUT_MS).toBe("12000");
    });

    it("re-prompts an invalid optional setting without repeating valid required fields", async () => {
      const prompts = [];
      const answers = ["no", "0", "5000"];
      let saved;
      await editCredentials({
        servers: ["github"], fields: ["GITHUB_TIMEOUT_MS"],
        store: { read: () => ({ stored: {
          GITHUB_TOKEN: "synthetic", GITHUB_REPOSITORY_ALLOWLIST: "example/*",
        }, defaults: {} }), write: (record) => { saved = record; } },
        ask: async ({ key }) => { prompts.push(key); return answers.shift(); },
      });
      expect(prompts).toEqual(["GITHUB_TIMEOUT_MS", "GITHUB_TIMEOUT_MS", "GITHUB_TIMEOUT_MS"]);
      expect(saved.GITHUB_TIMEOUT_MS).toBe("5000");
    });

    it("allows unscoped integrations to be skipped and accepts browser or SSH-key authentication", async () => {
      const prompts = [];
      let writes = 0;
      await editCredentials({
        store: { read: () => ({ stored: {}, defaults: {} }), write() { writes++; } },
        ask: async ({ key }) => { prompts.push(key); return ""; },
      });
      expect(prompts).toContain("GITHUB_ENABLE_MERGE");
      expect(prompts).not.toContain("JENKINS_API_TOKEN");
      expect(writes).toBe(0);
      expect(validateFields({ ATLASSIAN_BASE_URL: "https://example.test" }, ["atlassian"])).toEqual([]);
      expect(validateFields({}, ["ssh"])).toEqual([]);
      expect(validateFields({ ATLASSIAN_BASE_URL: "https://example.test", ATLASSIAN_EMAIL: "synthetic" },
        ["atlassian"])).toContainEqual({ key: "ATLASSIAN_PASSWORD", code: "needs-credentials" });
    });

    it("saves an explicitly cleared required field and reports that server as unready", async () => {
      let saved;
      await editCredentials({
        servers: ["jarvis"], fields: ["JARVIS_TOKEN"],
        store: { read: () => ({ stored: {
          JARVIS_BASE_URL: "https://example.test", JARVIS_TOKEN: "old",
        }, defaults: {} }), write: (record) => { saved = record; } },
        ask: async () => ":clear",
      });
      expect(saved.JARVIS_TOKEN).toBe("");
      expect(validateFields(saved, ["jarvis"])).toContainEqual({ key: "JARVIS_TOKEN", code: "needs-credentials" });
    });

  it("reopens populated selected fields for a repair without remembered failure state", async () => {
    const prompted = [];
    let saved;
    await editCredentials({
      servers: ["jarvis"], store: {
        read: () => ({ stored: { JARVIS_BASE_URL: "https://example.test", JARVIS_TOKEN: "expired" }, defaults: {} }),
        write: (record) => { saved = record; },
      },
      ask: async ({ key }) => { prompted.push(key); return key === "JARVIS_TOKEN" ? "corrected" : ""; },
    });
    expect(prompted).toEqual(["JARVIS_BASE_URL", "JARVIS_TOKEN"]);
    expect(saved.JARVIS_TOKEN).toBe("corrected");
  });

  it.each(["JARVIS_BASE_URL", "JARVIS_TOKEN"])("keeps a previously cleared token during %s repair", async (field) => {
    const prompts = [];
    const stored = { JARVIS_BASE_URL: "https://example.test", JARVIS_TOKEN: "" };
    let writes = 0;
    await editCredentials({
      servers: ["jarvis"], fields: [field],
      store: {
        read: () => ({ stored,
          defaults: { JARVIS_TOKEN: "stale-fallback" } }),
        write() { writes++; },
      },
      ask: async ({ key }) => {
        prompts.push(key);
        if (prompts.length > 1) throw new Error("must not re-prompt a kept clear");
        return "";
      },
    });
    expect(prompts).toEqual([field]);
    expect(writes).toBe(0);
    expect(stored.JARVIS_TOKEN).toBe("");
    expect(validateFields(stored, ["jarvis"])).toContainEqual({ key: "JARVIS_TOKEN", code: "needs-credentials" });
  });

  it("uses unprompted plaintext fallbacks for validation without importing or rewriting them", async () => {
    let saved;
    let writtenKeys;
    const result = await editCredentials({
      servers: ["github"], fields: ["GITHUB_TOKEN"],
      store: {
        read: () => ({ stored: { GITHUB_TOKEN: "old" }, defaults: {
          GITHUB_REPOSITORY_ALLOWLIST: "example/*", GITHUB_TIMEOUT_MS: "5000",
        } }),
        write: (record, keys) => { saved = record; writtenKeys = keys; },
      },
      ask: async () => "corrected",
    });
    expect(saved).toEqual({ GITHUB_TOKEN: "corrected" });
    expect(writtenKeys).toEqual(["GITHUB_TOKEN"]);
    expect(result.groups).toEqual(["github"]);
  });

  it.each(["https://example.test", ":clear"])(
    "reopens a cleared dependency after token entry and accepts %s", async (urlAnswer) => {
      const prompts = [];
      let saved;
      await editCredentials({
        servers: ["sonar"], fields: ["SONARQUBE_TOKEN"],
        store: {
          read: () => ({ stored: { SONARQUBE_URL: "" }, defaults: {} }),
          write: (record) => { saved = record; },
        },
        ask: async ({ key }) => {
          prompts.push(key);
          if (prompts.length > 2) throw new Error("must accept an acknowledged clear");
          return key === "SONARQUBE_TOKEN" ? "synthetic" : urlAnswer;
        },
      });
      expect(prompts).toEqual(["SONARQUBE_TOKEN", "SONARQUBE_URL"]);
      expect(saved).toEqual({ SONARQUBE_TOKEN: "synthetic", SONARQUBE_URL: urlAnswer === ":clear" ? "" : urlAnswer });
    });

  it("reports only changed groups and accepts SiteMinder Jenkins aliases without dedicated credentials", async () => {
    expect(validateFields({ JENKINS_BASE_URL: "https://example.test" }, ["jenkins"])).toEqual([]);
    expect(validateFields({ JENKINS_URL: "https://example.test", JENKINS_USER: "synthetic" }, ["jenkins"]))
      .toContainEqual({ key: "JENKINS_TOKEN", code: "needs-credentials" });
    expect(validateFields({ ADO_BASE_URL: "https://dev.azure.com/my-org",
      ADO_DEFAULT_COLLECTION: "my-org", ADO_PAT: "synthetic" }, ["ado"]))
      .toContainEqual({ key: "ADO_BASE_URL", code: "invalid-url" });
    let saved;
    const result = await editCredentials({
      servers: ["jarvis", "github"], fields: ["JARVIS_TOKEN"],
      store: { read: () => ({ stored: {
        JARVIS_BASE_URL: "https://example.test", JARVIS_TOKEN: "expired",
      }, defaults: { GITHUB_TOKEN: "synthetic", GITHUB_REPOSITORY_ALLOWLIST: "example/*" } }),
      write: (record) => { saved = record; } },
      ask: async () => "corrected",
    });
    expect(result.groups).toEqual(["jarvis"]);
    expect(saved.GITHUB_TOKEN).toBeUndefined();
  });

  it("does not save on cancellation or an unreadable store, and deduplicates shared groups", async () => {
    expect(selection(["jira", "confluence"]).groups).toEqual(["atlassian"]);
    let writes = 0;
    const store = {
      read: () => ({ stored: {}, defaults: {} }),
      write: () => { writes++; },
    };
    await expect(editCredentials({
      servers: ["jarvis"], store,
      ask: async () => { throw new CredentialFlowError("cancelled"); },
    })).rejects.toThrow("cancelled");
    await expect(editCredentials({
      servers: ["jarvis"], store: { ...store, read() { throw new Error("unreadable"); } },
      ask: async () => { throw new Error("should not prompt"); },
    })).rejects.toThrow("unreadable");
    expect(writes).toBe(0);
  });

  it("re-prompts a multiline secret without saving or changing a valid value", async () => {
    let saved;
    const answers = ["line1\nline2", "corrected"];
    const notices = [];
    await editCredentials({
      servers: ["jarvis"], fields: ["JARVIS_TOKEN"],
      store: {
        read: () => ({ stored: { JARVIS_BASE_URL: "https://example.test", JARVIS_TOKEN: "old" }, defaults: {} }),
        write: (record) => { saved = record; },
        notify: (errors) => notices.push(...errors),
      },
      ask: async () => answers.shift(),
    });
    expect(saved.JARVIS_TOKEN).toBe("corrected");
    expect(notices).toEqual([{ key: "JARVIS_TOKEN", code: "invalid-value" }]);
  });

  it("rejects foreign repair keys and keeps an explicit clear from reviving a fallback", async () => {
    const store = { read: () => ({ stored: {}, defaults: {} }), write() {} };
    await expect(editCredentials({ servers: ["jarvis"], fields: ["GITHUB_TOKEN"], store, ask() {} }))
      .rejects.toThrow("invalid-fields");
    let saved;
    await editCredentials({
      servers: ["github"], fields: ["GITHUB_API_URL"],
      store: {
        read: () => ({ stored: { GITHUB_TOKEN: "synthetic", GITHUB_REPOSITORY_ALLOWLIST: "example/*" },
          defaults: { GITHUB_API_URL: "https://example.test" } }),
        write: (record) => { saved = record; },
      },
      ask: async () => ":clear",
    });
    expect(saved.GITHUB_API_URL).toBe("");
  });
});

it.each([{}, { CUSTOM_TOKEN: "kept" }])("does not save a blank legacy --set answer for %j", async (stored) => {
  let writes = 0;
  await expect(setCredential({
    key: "CUSTOM_TOKEN",
    store: { read: () => ({ stored: { ...stored } }), write() { writes++; } },
    ask: async () => "",
  })).rejects.toThrow("empty-value");
  expect(writes).toBe(0);
});

it("keeps explicit clearing distinct from a blank legacy --set answer", async () => {
  let saved;
  const result = await setCredential({
    key: "CUSTOM_TOKEN",
    store: { read: () => ({ stored: { CUSTOM_TOKEN: "old" } }), write(record) { saved = record; } },
    ask: async () => ":clear",
  });
  expect(result.status).toBe("saved");
  expect(saved).toEqual({ CUSTOM_TOKEN: "" });
});

describe("readiness", () => {
  it("reports missing configuration without connecting or probing any selected server", async () => {
    const connected = [];
    const results = await verifyServers(["github", "rfcbuddy"], async (id) => {
      connected.push(id);
      return {
        listTools: async () => ({ tools: [{ name: "github_health", annotations: { readOnlyHint: true } }] }),
        callTool: async () => ({ content: [{ type: "text", text: "healthy" }] }),
        close: async () => {},
      };
    }, { GITHUB_TOKEN: "synthetic" });
    expect(results).toEqual({
      github: { status: "needs-credentials", protocol: false },
      rfcbuddy: { status: "needs-credentials", protocol: false },
    });
    expect(connected).toEqual([]);
  });

  it.each([
    [{ RFCBUDDY_URL: "invalid", RFCBUDDY_PAT: "synthetic" }, "invalid-url"],
    [{ GITHUB_TOKEN: "synthetic", GITHUB_REPOSITORY_ALLOWLIST: "example/*", GITHUB_ENABLE_MERGE: "invalid" }, "invalid-value"],
  ])("returns a configuration failure for %j without probing providers", async (settings, status) => {
    const server = status === "invalid-url" ? "rfcbuddy" : "github";
    const results = await verifyServers([server], async () => { throw new Error("must not connect"); }, settings);
    expect(results).toEqual({ [server]: { status, protocol: false } });
  });

  it("still verifies a configured server when another selected server lacks settings", async () => {
    const connected = [];
    const results = await verifyServers(["rfcbuddy", "github"], async (id) => {
      connected.push(id);
      return {
        listTools: async () => ({ tools: [{ name: "github_health", annotations: { readOnlyHint: true } }] }),
        callTool: async () => ({ content: [{ type: "text", text: "healthy" }] }),
        close: async () => {},
      };
    }, { GITHUB_TOKEN: "synthetic", GITHUB_REPOSITORY_ALLOWLIST: "example/*" });
    expect(connected).toEqual(["github"]);
    expect(results).toEqual({
      rfcbuddy: { status: "needs-credentials", protocol: false },
      github: { status: "authenticated", protocol: true },
    });
  });

  it("defers Cloud organization and Jenkins browser authentication to the actual client", async () => {
    const calls = [];
    const results = await verifyServers(["sonar", "jenkins"], async () => ({
      listTools: async () => ({ tools: [
        { name: "sonar_list_projects", annotations: { readOnlyHint: true } },
        { name: "get_controller_info", annotations: { readOnlyHint: true } },
      ] }),
      callTool: async ({ name }) => {
        calls.push(name);
        return { isError: true, content: [{ type: "text",
          text: "SonarQube Cloud project listing requires an organization argument." }] };
      },
      close: async () => {},
    }), verificationSettings);
    expect(calls).toEqual(["sonar_list_projects"]);
    expect(results.sonar.status).toBe("auth-pending-client");
    expect(results.jenkins.status).toBe("auth-pending-client");
  });

  it("continues after a transport close failure without claiming successful verification", async () => {
    const results = await verifyServers(["github", "jarvis"], async (id) => ({
      listTools: async () => ({ tools: [] }),
      close: async () => { if (id === "github") throw new Error("synthetic-close-failure"); },
    }), verificationSettings);
    expect(results.github).toEqual({ status: "protocol-error", protocol: false });
    expect(results.jarvis.status).toBe("authenticated");
  });

  it("reports all servers, retries independently, never returns provider data, and never invokes RFC writes", async () => {
    const called = [];
    const results = await verifyServers(["github", "jarvis", "rfcbuddy"], async (id) => {
      if (id === "jarvis") throw new Error("HTTP 401 synthetic-private-response");
      return {
        listTools: async () => ({ tools: [{ name: "github_health", annotations: { readOnlyHint: true } }] }),
        callTool: async ({ name }) => { called.push(name); return { content: [{ text: "private provider data" }] }; },
        close: async () => {},
      };
    }, verificationSettings);

    expect(results.github.status).toBe("authenticated");
    expect(results.jarvis.status).toBe("unauthorized");
    expect(results.rfcbuddy.status).toBe("auth-pending-client");
    expect(called).toEqual(["github_health"]);
    expect(JSON.stringify(results)).not.toContain("private");
  });

  it("does not trust a tool without a read-only annotation and distinguishes permission failures", async () => {
    const results = await verifyServers(["github", "jarvis"], async (id) => {
      if (id === "jarvis") throw new CredentialFlowError("forbidden");
      return {
        listTools: async () => ({ tools: [{ name: "github_health" }] }),
        callTool: async () => { throw new Error("must not call"); },
        close: async () => {},
      };
    }, verificationSettings);
    expect(results.github.status).toBe("auth-pending-client");
    expect(results.jarvis.status).toBe("forbidden");
  });
});

it.each([
  ["ado", "Error: fetch failed", "unreachable"],
  ["sonar", "Error: fetch failed", "unreachable"],
  ["github", "Error: fetch failed", "unreachable"],
  ["artifactory", "Error: fetch failed", "unreachable"],
  ["github", "fetch failed: TimeoutError", "timeout"],
  ["artifactory", "AbortError: The operation was aborted.", "timeout"],
  ["ado", "Set ADO_DEFAULT_COLLECTION to the Cloud organization name for list_projects.", "needs-credentials"],
  ["github", "GITHUB_TOKEN is not set. Run credential setup.", "needs-credentials"],
  ["github", "GITHUB_REPOSITORY_ALLOWLIST is required. Configure exact owner/repo entries or owner/* wildcards.", "needs-credentials"],
  ["ado", "ADO_PAT is not set. Run credential setup.", "needs-credentials"],
  ["ado", "ADO_BASE_URL is not set. Configure an explicit HTTPS Azure DevOps Cloud or Server URL.", "needs-credentials"],
  ["sonar", "SONARQUBE_URL is not set. Configure an explicit HTTPS SonarQube Cloud or Server URL.", "needs-credentials"],
  ["sonar", "SONARQUBE_TOKEN is not set", "needs-credentials"],
  ["artifactory", "ARTIFACTORY_URL is not set. Run credential setup.", "needs-credentials"],
  ["artifactory", "ARTIFACTORY_EMAIL and ARTIFACTORY_PASSWORD are required in the RAVEN credential store; Atlassian credentials are not reused implicitly.", "needs-credentials"],
  ["github", "HTTP 403 fetch failed", "forbidden"],
  ["sonar", "Unexpected provider response", "provider-error"],
  ["github", "GITHUB_API_URL must use HTTPS.", "provider-error"],
  ["artifactory", "Build name and number are required.", "provider-error"],
])("classifies %s provider probe errors (%s) as %s without exposing details", async (server, message, status) => {
  const tools = ["list_projects", "sonar_list_projects", "github_health", "artifactory_ping"]
    .map((name) => ({ name, annotations: { readOnlyHint: true } }));
  const result = await verifyServers([server], async () => ({
    listTools: async () => ({ tools }),
    callTool: async () => ({ isError: true, content: [{ type: "text", text: message }] }),
    close: async () => {},
  }), verificationSettings);
  expect(result).toEqual({ [server]: { status, protocol: true } });
});

it("classifies a missing setting during connection without exposing the diagnostic", async () => {
  const result = await verifyServers(["github"], async () => {
    throw new Error("GITHUB_TOKEN is not set. Run credential setup.");
  }, verificationSettings);
  expect(result).toEqual({ github: { status: "needs-credentials", protocol: false } });
});

it("keeps legacy offline inspection distinct from network verification and rejects non-terminal setup", () => {
  expect(parseOptions(["--verify"]).action).toBe("inspect");
  expect(parseOptions(["verify", "--servers", "jarvis"]).action).toBe("verify");
  expect(() => parseOptions(["--verify", "--result-file", "forbidden"])).toThrow("invalid-arguments");
  const wrapper = fileURLToPath(new URL("./setup-credentials-mac.mjs", import.meta.url));
  const helper = fileURLToPath(new URL("./credential-flow.mjs", import.meta.url));
  const describe = (script) => spawnSync(process.execPath, [script, "describe"], { encoding: "utf8" });
  const direct = describe(helper);
  const legacy = describe(wrapper);
  expect(legacy.status, legacy.stderr).toBe(0);
  expect(legacy.stdout).toBe(direct.stdout);
  const cancelled = spawnSync(process.execPath, [wrapper], { encoding: "utf8", input: "" });
  expect(cancelled.status).toBe(1);
  expect(JSON.parse(cancelled.stdout).error).toBe(process.platform === "linux"
    ? "credential-store-unsupported" : "interactive-terminal-required");
});

it("rejects ignored describe arguments in both the parser and executable", () => {
  expect(() => parseOptions(["describe", "--servers", "jarvis"])).toThrow("invalid-arguments");
  const helper = fileURLToPath(new URL("./credential-flow.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [helper, "describe", "--servers", "jarvis"],
    { encoding: "utf8", timeout: 10000 });
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout).error).toBe("invalid-arguments");
});

it.each([{}, { GITHUB_REPOSITORY_ALLOWLIST: "example/*" },
  { GITHUB_REPOSITORY_ALLOWLIST: "example/*", GITHUB_TOKEN: "" }])(
  "validates stored settings plus environment overrides before executable verification: %j", (overrides) => {
    const directory = mkdtempSync(join(tmpdir(), "raven-verify-settings-"));
    try {
      const scripts = join(directory, "scripts");
      const sdk = join(directory, "node_modules", "@modelcontextprotocol", "sdk");
      mkdirSync(scripts);
      mkdirSync(join(directory, "packages", "auth", "dist"), { recursive: true });
      mkdirSync(sdk, { recursive: true });
      for (const name of ["credential-flow.mjs", "setup-credentials.lib.mjs", "setup-credentials-mac.lib.mjs"]) {
        copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(scripts, name));
      }
      writeFileSync(join(directory, "packages", "auth", "dist", "load-env.js"),
        'export function readDpapiRecord() { return { GITHUB_TOKEN: "synthetic" }; }');
      writeFileSync(join(directory, "server-catalog.json"), JSON.stringify({
        servers: [{ id: "github", package: "@nrs/github-mcp", entrypoint: "unused" }],
      }));
      writeFileSync(join(sdk, "package.json"), JSON.stringify({
        type: "module", exports: { "./client/index.js": "./client.mjs", "./client/stdio.js": "./transport.mjs" },
      }));
      writeFileSync(join(sdk, "client.mjs"), `
        export class Client {
          async connect() { console.log("fixture-connected"); }
          async listTools() { return { tools: [{ name: "github_health", annotations: { readOnlyHint: true } }] }; }
          async callTool() { return { content: [{ type: "text", text: "private-provider-data" }] }; }
          async close() {}
        }
      `);
      writeFileSync(join(sdk, "transport.mjs"), 'export class StdioClientTransport {}');
      const env = { ...process.env };
      for (const key of ["GITHUB_TOKEN", "GITHUB_REPOSITORY_ALLOWLIST", "GITHUB_API_URL",
        "GITHUB_ENABLE_AUTOFIX", "GITHUB_ENABLE_MERGE", "GITHUB_TIMEOUT_MS"]) delete env[key];
      Object.assign(env, overrides);
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { pathToFileURL } from "node:url";
        Object.defineProperty(process, "platform", { value: "win32" });
        const helper = process.argv[1];
        process.argv[1] = "fixture-runner.mjs";
        const { runCredentialCli } = await import(pathToFileURL(helper));
        await runCredentialCli(["verify", "--servers", "github"]);
      `, join(scripts, "credential-flow.mjs")], { env, encoding: "utf8", timeout: 10000 });
      const configured = Boolean(overrides.GITHUB_REPOSITORY_ALLOWLIST) && overrides.GITHUB_TOKEN !== "";
      expect(result.status, result.stderr).toBe(configured ? 0 : 2);
      const outcome = JSON.parse(result.stdout.trim().split("\n").at(-1));
      expect(outcome.results.github).toEqual({
        status: configured ? "authenticated" : "needs-credentials", protocol: configured,
      });
      expect(result.stdout.includes("fixture-connected")).toBe(configured);
      expect(result.stdout).not.toContain("private-provider-data");
      expect(result.stdout).not.toContain("synthetic");
    } finally { rmSync(directory, { recursive: true, force: true }); }
  },
);

it.each([
  ["LF paste", ["first-piece\nsecond-private-piece\n"]],
  ["CRLF paste", ["first-piece\r\nsecond-private-piece\r\n"]],
  ["fragmented bracketed paste", ["\x1b[20", "0~first-piece\n", "second-private-piece\n\x1b[2", "01~"]],
  ["unterminated bracketed paste", ["\x1b[200~first-piece\nsecond-private-piece"]],
  ["Ctrl+C during bracketed paste", ["\x1b[200~first-piece", "\x03"], undefined, "cancelled"],
  ["single-line Unicode paste", ["\x1b[200~a\u0313-\u1403-\u00e9-e\u0301-\u{1f985}", "\x1b[201~", "\r"],
    "a\u0313-\u1403-\u00e9-e\u0301-\u{1f985}"],
])("handles %s at the secret input boundary without leaking input", (_name, chunks, expected, failure = "invalid-input") => {
  const directory = mkdtempSync(join(tmpdir(), "raven-secret-paste-"));
  try {
    const scripts = join(directory, "scripts");
    mkdirSync(scripts);
    mkdirSync(join(directory, "packages", "auth", "dist"), { recursive: true });
    for (const name of ["credential-flow.mjs", "setup-credentials.lib.mjs", "setup-credentials-mac.lib.mjs"]) {
      copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(scripts, name));
    }
    writeFileSync(join(directory, "packages", "auth", "dist", "load-env.js"), `
      export function readDpapiRecord() { return {}; }
      export function updateDpapiRecord(update) {
        const record = update({});
        if (record.GITHUB_TOKEN !== ${JSON.stringify(expected)}) throw new Error("unexpected credential saved");
        console.log("fixture-saved");
      }
    `);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { pathToFileURL } from "node:url";
      import { PassThrough } from "node:stream";
      const input = new PassThrough();
      input.isTTY = true;
      input.setRawMode = (mode) => { input.isRaw = mode; };
      Object.defineProperty(process, "stdin", { value: input });
      Object.defineProperty(process, "platform", { value: "win32" });
      Object.defineProperty(process.stdout, "isTTY", { value: true });
      const write = process.stdout.write.bind(process.stdout);
      let feeding = false;
      process.stdout.write = (text, ...args) => {
        const result = write(text, ...args);
        if (!feeding && String(text).includes("GITHUB_TOKEN (")) {
          feeding = true;
          const chunks = ${JSON.stringify(chunks)};
          const feed = () => {
            if (chunks.length) { input.write(chunks.shift()); setImmediate(feed); }
            else input.end();
          };
          setImmediate(feed);
        }
        return result;
      };
      const helper = process.argv[1];
      process.argv[1] = "fixture-runner.mjs";
      const { runCredentialCli } = await import(pathToFileURL(helper));
      await runCredentialCli(["--set", "GITHUB_TOKEN"]);
      console.log("fixture-raw:" + input.isRaw);
    `, join(scripts, "credential-flow.mjs")], { encoding: "utf8", timeout: 10000 });
    expect(result.status, result.stderr).toBe(expected ? 0 : 1);
    if (expected) {
      expect(result.stdout).toContain('"status":"saved"');
      expect(result.stdout).toContain("fixture-saved");
      expect(result.stdout).not.toContain(expected);
    } else {
      expect(result.stdout).toContain(`"error":"${failure}"`);
      expect(result.stdout).not.toContain("fixture-saved");
    }
    expect(result.stdout).not.toContain("first-piece");
    expect(result.stdout).not.toContain("second-private-piece");
    expect(result.stderr).not.toContain("second-private-piece");
    expect(result.stdout).toContain("fixture-raw:false");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it.each([
  ["ado", "ADO_PAT", { ADO_BASE_URL: "https://example.test/tfs" }],
  ["github", "GITHUB_TOKEN", { GITHUB_REPOSITORY_ALLOWLIST: "example/*" }],
])("forwards launch environment prerequisites through an executable scoped %s edit", (server, field, environment) => {
  const directory = mkdtempSync(join(tmpdir(), "raven-edit-environment-"));
  const scripts = join(directory, "scripts");
  try {
    mkdirSync(scripts);
    mkdirSync(join(directory, "packages", "auth", "dist"), { recursive: true });
    for (const name of ["credential-flow.mjs", "setup-credentials.lib.mjs", "setup-credentials-mac.lib.mjs"]) {
      copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(scripts, name));
    }
    writeFileSync(join(directory, "packages", "auth", "dist", "load-env.js"), `
      export function readDpapiRecord() { return { ${field}: "old" }; }
      export function updateDpapiRecord(update) {
        const record = update(readDpapiRecord());
        console.log("fixture-keys:" + Object.keys(record).sort().join(","));
      }
    `);
    const helper = join(scripts, "credential-flow.mjs");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { pathToFileURL } from "node:url";
      Object.defineProperty(process, "platform", { value: "win32" });
      Object.defineProperty(process.stdin, "isTTY", { value: true });
      Object.defineProperty(process.stdout, "isTTY", { value: true });
      const helper = process.argv[1];
      process.argv[1] = "fixture-runner.mjs";
      const { runCredentialCli } = await import(pathToFileURL(helper));
      await runCredentialCli(["edit", "--servers", "${server}", "--fields", "${field}"]);
    `, helper], { input: "corrected\n", env: { ...process.env, ...environment }, encoding: "utf8", timeout: 10000 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('"status":"saved"');
    expect(result.stdout).toContain(`fixture-keys:${field}\n`);
    for (const key of Object.keys(environment)) expect(result.stdout).not.toContain(`${key} (`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each(["YES", " yes ", "no"])("normalizes the clear confirmation %j without an optional field label", (answer) => {
  const directory = mkdtempSync(join(tmpdir(), "raven-clear-prompt-"));
  const scripts = join(directory, "scripts");
  try {
    mkdirSync(scripts);
    mkdirSync(join(directory, "packages", "auth", "dist"), { recursive: true });
    for (const name of ["credential-flow.mjs", "setup-credentials.lib.mjs", "setup-credentials-mac.lib.mjs"]) {
      copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(scripts, name));
    }
    writeFileSync(join(directory, "packages", "auth", "dist", "load-env.js"),
      'export function clearDpapiRecord() { console.log("fixture-cleared"); return true; }');
    const helper = join(scripts, "credential-flow.mjs");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { pathToFileURL } from "node:url";
      Object.defineProperty(process, "platform", { value: "win32" });
      Object.defineProperty(process.stdin, "isTTY", { value: true });
      Object.defineProperty(process.stdout, "isTTY", { value: true });
      const helper = process.argv[1];
      process.argv[1] = "fixture-runner.mjs";
      const { runCredentialCli } = await import(pathToFileURL(helper));
      await runCredentialCli(["--clear"]);
    `, helper], { input: answer + "\n", encoding: "utf8", timeout: 10000 });
    expect(result.stdout).toContain("Type yes to remove ALL stored Raven settings: ");
    expect(result.stdout).not.toContain("(optional)");
    expect(result.status, result.stderr).toBe(answer === "no" ? 1 : 0);
    if (answer === "no") expect(result.stdout).not.toContain("fixture-cleared");
    else expect(result.stdout).toContain('"status":"cleared"');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "win32").each(["Set", "Unset"])("rejects an explicitly empty Windows -%s", (mode) => {
  const wrapper = fileURLToPath(new URL("./setup-credentials.ps1", import.meta.url));
  const result = spawnSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
    `& '${wrapper.replaceAll("'", "''")}' -${mode} ''; exit $LASTEXITCODE`,
  ], { encoding: "utf8", timeout: 10000 });
  expect(result.status, result.stderr).toBe(2);
  expect(result.stderr).toMatch(/non-empty\s+setting name/);
  expect(result.stdout).not.toContain("Raven credential setup");
});

it.each([
  ["win32", "OTHER"], ["darwin", "OTHER"],
  ["win32", "EDITED"], ["darwin", "EDITED"],
])("handles a concurrent %s edit to %s at the store transaction boundary", (platform, changedKey) => {
  const directory = mkdtempSync(join(tmpdir(), "raven-transaction-"));
  const scripts = join(directory, "scripts");
  const auth = join(directory, "packages", "auth", "dist", "load-env.js");
  try {
    mkdirSync(scripts);
    mkdirSync(dirname(auth), { recursive: true });
    for (const name of ["credential-flow.mjs", "setup-credentials.lib.mjs", "setup-credentials-mac.lib.mjs"]) {
      copyFileSync(fileURLToPath(new URL(name, import.meta.url)), join(scripts, name));
    }
    writeFileSync(auth, `
      let record = { EDITED: "original", KEPT: "retained" };
      const interleave = () => { record[${JSON.stringify(changedKey)}] = "concurrent"; };
      export const readDpapiRecord = () => ({ ...record });
      export function writeDpapiRecord(next) {
        interleave();
        record = next;
      }
      export function updateDpapiRecord(update) {
        interleave();
        record = update({ ...record });
      }
      export const readKeychainRecord = readDpapiRecord;
      export const writeKeychainRecord = writeDpapiRecord;
      export const updateKeychainRecord = updateDpapiRecord;
      export const snapshot = () => record;
    `);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { pathToFileURL } from "node:url";
      Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
      const [helper, auth] = process.argv.slice(1);
      process.argv[1] = "fixture-runner.mjs";
      const { credentialStore } = await import(pathToFileURL(helper));
      const { snapshot } = await import(pathToFileURL(auth));
      const store = await credentialStore();
      const { stored } = store.read();
      stored.EDITED = "requested";
      let error = null;
      try { store.write(stored, ["EDITED"]); }
      catch (failure) { error = failure.code ?? failure.message; }
      console.log(JSON.stringify({ error, record: snapshot() }));
    `, join(scripts, "credential-flow.mjs"), auth], { encoding: "utf8", timeout: 10000 });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(changedKey === "EDITED"
      ? { error: "credential-store-changed", record: { EDITED: "concurrent", KEPT: "retained" } }
      : { error: null, record: { EDITED: "requested", KEPT: "retained", OTHER: "concurrent" } });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "win32")("runs the Windows wrapper when multiple Node installations are on PATH", () => {
  const directory = mkdtempSync(join(tmpdir(), "raven-node-path-"));
  try {
    copyFileSync(process.execPath, join(directory, "node.exe"));
    const wrapper = fileURLToPath(new URL("./setup-credentials.ps1", import.meta.url));
    const result = spawnSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", wrapper, "-Action", "describe",
    ], { env: { ...process.env, PATH: `${dirname(process.execPath)};${directory};${process.env.PATH}` },
      encoding: "utf8", timeout: 30000 });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).schemaVersion).toBe(1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "win32").each(["https_proxy=synthetic-proxy", "VALID=synthetic\nhttps_proxy=synthetic-proxy"])(
  "retains a legacy file with rejected setting names: %s", (legacy) => {
    const directory = mkdtempSync(join(tmpdir(), "raven-invalid-import-"));
    try {
      mkdirSync(join(directory, ".raven"));
      const path = join(directory, ".raven", ".env");
      writeFileSync(path, legacy);
      const helper = fileURLToPath(new URL("./credential-flow.mjs", import.meta.url));
      const result = spawnSync(process.execPath, [helper, "--import-env"], {
        env: { ...process.env, USERPROFILE: directory }, encoding: "utf8", timeout: 30000,
      });
      expect(result.status, result.stderr).toBe(1);
      const outcome = JSON.parse(result.stdout);
      expect(outcome.complete).toBe(false);
      expect(outcome.pending).toContain("https_proxy");
      expect(outcome.invalid).toEqual(["https_proxy"]);
      expect(outcome.nextSteps.join(" ")).not.toContain("then delete");
      expect(result.stdout).not.toContain("synthetic");
      expect(readFileSync(path, "utf8")).toBe(legacy);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it.skipIf(!["win32", "linux"].includes(process.platform))("never consumes a leftover plaintext file during check", () => {
  const directory = mkdtempSync(join(tmpdir(), "raven-legacy-check-"));
  const helper = fileURLToPath(new URL("./credential-flow.mjs", import.meta.url));
  const env = { ...process.env, HOME: directory, USERPROFILE: directory };
  delete env.JARVIS_BASE_URL;
  delete env.JARVIS_TOKEN;
  try {
    mkdirSync(join(directory, ".raven"));
    const path = join(directory, ".raven", ".env");
    const legacy = "JARVIS_BASE_URL=https://example.test\nJARVIS_TOKEN=synthetic-legacy-only\n";
    writeFileSync(path, legacy);
    const result = spawnSync(process.execPath, [helper, "check", "--servers", "jarvis"],
      { env, encoding: "utf8", timeout: 15000 });
    expect(result.status, result.stderr).toBe(2);
    expect(JSON.parse(result.stdout).errors).toContainEqual({ key: "JARVIS_TOKEN", code: "needs-credentials" });
    expect(result.stdout).not.toContain("synthetic-legacy-only");
    expect(readFileSync(path, "utf8")).toBe(legacy);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "win32")("round-trips setup credentials through the shared DPAPI loader and legacy inspection", async () => {
  const directory = mkdtempSync(join(tmpdir(), "raven-dpapi-test-"));
  const { readDpapiRecord, writeDpapiRecord, updateDpapiRecord, clearDpapiRecord, loadDpapi } =
    await import(new URL("../packages/auth/dist/load-env.js", import.meta.url));
  const path = join(directory, ".raven", ".env.dpapi");
  try {
    const expected = { RAVEN_TEST_DPAPI_TOKEN: "synthetic-\u0061\u0313-\u1403-\u00e9-e\u0301-\u{1f985}\nnext-line", RAVEN_TEST_DPAPI_CLEAR: "" };
    writeDpapiRecord(expected, undefined, path);
    expect(readDpapiRecord(undefined, path)).toEqual(expected);
    updateDpapiRecord((current) => ({ ...current, RAVEN_TEST_DPAPI_EXTRA: "updated" }), undefined, path);
    expect(readDpapiRecord(undefined, path)).toEqual({ ...expected, RAVEN_TEST_DPAPI_EXTRA: "updated" });
    writeDpapiRecord(expected, undefined, path);
    loadDpapi({ path });
    expect(process.env.RAVEN_TEST_DPAPI_TOKEN).toBe(expected.RAVEN_TEST_DPAPI_TOKEN);
    expect(process.env.RAVEN_TEST_DPAPI_CLEAR).toBeUndefined();
    process.env.RAVEN_TEST_DPAPI_TOKEN = "explicit-override";
    loadDpapi({ path });
    expect(process.env.RAVEN_TEST_DPAPI_TOKEN).toBe("explicit-override");
    const nodeWrapper = fileURLToPath(new URL("./setup-credentials-mac.mjs", import.meta.url));
    const windowsWrapper = fileURLToPath(new URL("./setup-credentials.ps1", import.meta.url));
    writeFileSync(join(directory, ".raven", ".env"), 'SMTP_FROM="Raven" <raven@x>\n');
    const checked = spawnSync(process.execPath, [nodeWrapper, "check", "--servers", "jarvis"], {
      env: { ...process.env, USERPROFILE: directory,
        JARVIS_BASE_URL: "https://example.test", JARVIS_TOKEN: "synthetic" },
      encoding: "utf8", timeout: 30000,
    });
    expect(checked.status, checked.stderr).toBe(0);
    expect(JSON.parse(checked.stdout).errors).toEqual([]);
    for (const [command, args] of [
      [process.execPath, [nodeWrapper, "--verify"]],
      ["powershell.exe", ["-NoProfile", "-NonInteractive", "-File", windowsWrapper, "-Verify"]],
    ]) {
      const inspected = spawnSync(command, args, {
        env: { ...process.env, USERPROFILE: directory }, encoding: "utf8", timeout: 30000,
      });
      expect(inspected.status, inspected.stderr).toBe(0);
      expect(JSON.parse(inspected.stdout).keys.RAVEN_TEST_DPAPI_CLEAR).toBe("cleared");
      expect(inspected.stdout).not.toContain("synthetic-token");
    }
    expect(readFileSync(path, "utf8")).not.toContain("synthetic-token");
    for (const corrupt of ["", "{not-json", "null", "0", "true", "[]", "[{}]", '{"BAD":7}']) {
      writeFileSync(path, corrupt);
      expect(() => readDpapiRecord(undefined, path)).toThrow("DPAPI credential store");
      expect(readFileSync(path, "utf8")).toBe(corrupt);
    }
    expect(clearDpapiRecord(path)).toBe(true);
    expect(clearDpapiRecord(path)).toBe(false);
  } finally {
    delete process.env.RAVEN_TEST_DPAPI_TOKEN;
    delete process.env.RAVEN_TEST_DPAPI_CLEAR;
    rmSync(directory, { recursive: true, force: true });
  }
}, 90000);

it("rejects a surviving non-MCP process and retries corrected authentication in the same runtime", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const directory = mkdtempSync(join(root, ".credential-protocol-test-"));
  const helper = join(directory, "scripts", "credential-flow.mjs");
  const server = join(directory, "server.mjs");
  const run = (token) => spawnSync(process.execPath, [helper, "verify", "--servers", "jarvis"], {
    env: { ...process.env, HOME: directory, USERPROFILE: directory, RAVEN_TEST_TOKEN: token,
      JARVIS_BASE_URL: "https://example.test", JARVIS_TOKEN: "synthetic" },
    encoding: "utf8", timeout: 30000,
  });
  try {
    mkdirSync(join(directory, "scripts"));
    mkdirSync(join(directory, "packages", "auth", "dist"), { recursive: true });
    writeFileSync(join(directory, "packages", "auth", "dist", "load-env.js"), `
      export function readDpapiRecord() { return {}; }
      export function readKeychainRecord() { return {}; }
    `);
    writeFileSync(join(directory, "server-catalog.json"), JSON.stringify({
      servers: [{ id: "jarvis", package: "@test/jarvis", entrypoint: "server.mjs" }],
    }));
    copyFileSync(fileURLToPath(new URL("./credential-flow.mjs", import.meta.url)), helper);
    copyFileSync(fileURLToPath(new URL("./setup-credentials.lib.mjs", import.meta.url)),
      join(directory, "scripts", "setup-credentials.lib.mjs"));
    copyFileSync(fileURLToPath(new URL("./setup-credentials-mac.lib.mjs", import.meta.url)),
      join(directory, "scripts", "setup-credentials-mac.lib.mjs"));
    writeFileSync(server, "setInterval(() => {}, 1000);");
    const notMcp = run("expired");
    expect(notMcp.status, notMcp.stderr).toBe(2);
    expect(JSON.parse(notMcp.stdout).results.jarvis.status).not.toBe("authenticated");
    writeFileSync(server, `
      import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
      import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
      if (process.env.RAVEN_TEST_TOKEN !== "corrected") {
        console.error("HTTP 401 synthetic-private-response");
        process.exit(1);
      }
      const server = new McpServer({ name: "fixture", version: "1.0.0" });
      server.registerTool("fixture_read", { description: "fixture", annotations: { readOnlyHint: true } },
        async () => ({ content: [{ type: "text", text: "fixture" }] }));
      await server.connect(new StdioServerTransport());
    `);
    const installedHelper = readFileSync(helper, "utf8");
    const failed = run("expired");
    expect(failed.status, failed.stderr).toBe(2);
    expect(JSON.parse(failed.stdout).results.jarvis.status).toBe("unauthorized");
    expect(failed.stdout).not.toContain("synthetic-private");
    const corrected = run("corrected");
    expect(corrected.status, corrected.stderr).toBe(0);
    expect(JSON.parse(corrected.stdout).results.jarvis).toEqual({ status: "authenticated", protocol: true });
    expect(readFileSync(helper, "utf8")).toBe(installedHelper);
  } finally { rmSync(directory, { recursive: true, force: true }); }
}, 40000);
