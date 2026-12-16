#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { Transform, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CredentialFlowError, editCredentials, groups, guidance, selection, serverGroups, validateFields,
} from "./setup-credentials.lib.mjs";
import {
  applyAnswer, hasLineBreak, importOutcome, isSensitiveName, mergeEnvFile, normalizeAnswer, parseArgs,
} from "./setup-credentials-mac.lib.mjs";

export { CredentialFlowError, editCredentials, selection, validateFields } from "./setup-credentials.lib.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const probes = {
  ado: "list_projects", sonar: "sonar_list_projects", github: "github_health",
  artifactory: "artifactory_ping",
};
const statuses = new Set([
  "authenticated", "auth-pending-client", "needs-credentials", "invalid-url", "invalid-value",
  "unauthorized", "forbidden", "unreachable", "timeout", "protocol-error", "provider-error",
]);

export function atomicWrite(path, content, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx", mode });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function runtimeModules() {
  const candidates = [
    join(root, "packages", "auth", "dist", "load-env.js"),
    join(root, "runtime", "node_modules", "@nrs", "auth", "dist", "load-env.js"),
  ];
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) throw new CredentialFlowError("runtime-unavailable");
  return { url: pathToFileURL(path), require: createRequire(path) };
}

export async function credentialStore() {
  const modules = runtimeModules();
  const auth = await import(modules.url);
  const readStored = () => {
    if (process.platform === "win32") return auth.readDpapiRecord();
    if (process.platform === "darwin") return auth.readKeychainRecord();
    return null;
  };
  const requireStore = () => {
    if (!["win32", "darwin"].includes(process.platform)) {
      throw new CredentialFlowError("credential-store-unsupported");
    }
  };
  let original;
  return {
    read() {
      original = readStored() ?? {};
      return { stored: { ...original }, defaults: {} };
    },
    inspect() {
      requireStore();
      const stored = readStored();
      if (stored === null) throw new CredentialFlowError("credential-store-missing");
      return { schemaVersion: 1, status: "stored", keys: Object.fromEntries(
        Object.entries(stored).map(([key, value]) => [key, value === "" ? "cleared" : "set"])) };
    },
    write(record, keys) {
      requireStore();
      const merge = (current) => {
        if (keys.some((key) => original[key] !== current[key])) throw new CredentialFlowError("credential-store-changed");
        const merged = { ...current };
        for (const key of keys) {
          if (Object.hasOwn(record, key)) merged[key] = record[key];
          else delete merged[key];
        }
        return merged;
      };
      if (process.platform === "win32") auth.updateDpapiRecord(merge);
      else if (process.platform === "darwin") auth.updateKeychainRecord(merge);
    },
    import(path = join(homedir(), ".raven", ".env")) {
      requireStore();
      const file = auth.readLegacyEnvFile(path);
      if (!file) throw new CredentialFlowError("legacy-file-unreadable");
      this.read();
      const result = mergeEnvFile(original, file.values, file.truncatedKeys);
      if (result.imported.length) this.write(result.record, result.imported);
      const outcome = importOutcome([...new Set([
        ...file.truncatedKeys, ...result.multiline, ...result.invalid,
      ])], result.alreadyStored);
      return { schemaVersion: 1, status: "imported", imported: result.imported,
        invalid: result.invalid, multiline: result.multiline, ...outcome,
        nextSteps: outcome.complete
          ? ["Inspect the stored keys, then delete the imported file yourself."]
          : ["Keep the imported file for now. Store or confirm every pending setting before deleting it."] };
    },
    clear() {
      requireStore();
      if (process.platform === "darwin") return auth.clearKeychainRecord();
      return auth.clearDpapiRecord();
    },
  };
}

export function classifyFailure(error) {
  if (error instanceof CredentialFlowError && statuses.has(error.code)) return error.code;
  const text = error instanceof Error ? error.message : String(error);
  if (/\b401\b/.test(text)) return "unauthorized";
  if (/\b403\b/.test(text)) return "forbidden";
  if (/\bSet ADO_DEFAULT_COLLECTION\b/.test(text) ||
      /\b(?:ADO|SONARQUBE|GITHUB|ARTIFACTORY)_[A-Z_]+ (?:is (?:not set|required)|are required)\b/.test(text)) {
    return "needs-credentials";
  }
  if (/timeout|timed out|ETIMEDOUT|\b(?:AbortError|aborted)\b/i.test(text)) return "timeout";
  if (/\b(?:ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|fetch failed)\b/i.test(text)) return "unreachable";
  return "provider-error";
}

function probeStatus(id, result) {
  if (!result.isError) return "authenticated";
  const error = JSON.stringify(result);
  if (id === "sonar" && error.includes("SonarQube Cloud project listing requires an organization argument.")) {
    return "auth-pending-client";
  }
  return classifyFailure(error);
}

export async function verifyServers(servers, connect, settings = {}) {
  selection(servers);
  const results = {};
  for (const id of servers) {
    const errors = validateFields(settings, [serverGroups[id]]);
    if (errors.length) {
      results[id] = { status: errors[0].code, protocol: false };
      continue;
    }
    let client;
    try {
      client = await connect(id);
      const listed = await client.listTools({}, { timeout: 10000 });
      const probe = probes[id];
      if (probe) {
        if (!listed.tools.some((tool) => tool.name === probe && tool.annotations?.readOnlyHint === true)) {
          results[id] = { status: "auth-pending-client", protocol: true };
          continue;
        }
        const result = await client.callTool({ name: probe, arguments: {} }, undefined, { timeout: 10000 });
        results[id] = { status: probeStatus(id, result), protocol: true };
      } else {
        // Jarvis authenticates its upstream while establishing the proxy connection.
        results[id] = { status: id === "jarvis" ? "authenticated" : "auth-pending-client", protocol: true };
      }
    } catch (error) {
      results[id] = { status: classifyFailure(error), protocol: Boolean(client) };
    } finally {
      if (client) {
        try { await client.close(); }
        catch { results[id] = { status: "protocol-error", protocol: false }; }
      }
    }
  }
  return results;
}

async function connectServer(id) {
  const modules = runtimeModules();
  const { Client } = await import(pathToFileURL(modules.require.resolve("@modelcontextprotocol/sdk/client/index.js")));
  const { StdioClientTransport } = await import(pathToFileURL(modules.require.resolve("@modelcontextprotocol/sdk/client/stdio.js")));
  const catalog = JSON.parse(readFileSync(join(root, existsSync(join(root, "server-catalog.json"))
    ? "server-catalog.json" : "release/server-catalog.json"), "utf8"));
  const server = catalog.servers.find((entry) => entry.id === id);
  if (!server) throw new CredentialFlowError("invalid-selection");
  const bundled = existsSync(join(root, "runtime", "node_modules"));
  const entrypoint = bundled
    ? join(root, "runtime", "node_modules", server.package, "dist", "index.js")
    : join(root, ...server.entrypoint.split("/"));
  const env = { ...process.env };
  if (bundled) {
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = `${join(root, "runtime")}${delimiter}${env[pathKey] ?? ""}`;
    env.RAVEN_BUNDLED_RUNTIME = "1";
  }
  const transport = new StdioClientTransport({
    command: process.execPath, args: [entrypoint], cwd: homedir(), env, stderr: "pipe",
  });
  // Only an allowlisted status escapes this process; never forward server logs or provider data.
  let stderr = "";
  transport.stderr?.on("data", (chunk) => { if (stderr.length < 4096) stderr += chunk.toString(); });
  const client = new Client({ name: "raven-setup-verification", version: "1.0.0" });
  try {
    await client.connect(transport, { timeout: 10000 });
  } catch (error) {
    await client.close();
    throw new CredentialFlowError(classifyFailure(`${error instanceof Error ? error.message : ""} ${stderr}`));
  }
  return client;
}

export function parseOptions(argv) {
  if (["--import-env", "--set", "--unset", "--clear", "-h"].includes(argv[0])) {
    try { return parseArgs(argv); }
    catch { throw new CredentialFlowError("invalid-arguments"); }
  }
  const actions = ["edit", "check", "verify", "describe", "inspect", "help"];
  let action = "edit";
  let args = argv;
  if (argv[0] === "--verify") { action = "inspect"; args = argv.slice(1); }
  else if (argv[0] === "--help") { action = "help"; args = argv.slice(1); }
  else if (actions.includes(argv[0])) { action = argv[0]; args = argv.slice(1); }
  const options = { action };
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (!["--servers", "--fields", "--result-file"].includes(key) || !args[i + 1]) throw new CredentialFlowError("invalid-arguments");
    options[key.slice(2)] = key === "--result-file" ? args[i + 1] : args[i + 1].split(",");
  }
  if ((action !== "edit" && (options.fields || options["result-file"])) ||
      (["check", "verify"].includes(action) && !options.servers) ||
      (["inspect", "help", "describe"].includes(action) && args.length)) {
    throw new CredentialFlowError("invalid-arguments");
  }
  return options;
}

export async function setCredential({ key, store, ask }) {
  const { stored } = store.read();
  let answer;
  do {
    answer = normalizeAnswer(await ask({ key, secret: isSensitiveName(key) }),
      { sensitive: isSensitiveName(key) });
    if (hasLineBreak(answer)) store.notify?.([{ key, code: "invalid-value" }]);
  } while (hasLineBreak(answer));
  if (!answer) throw new CredentialFlowError("empty-value");
  applyAnswer(stored, key, answer);
  store.write(stored, [key]);
  return { schemaVersion: 1, status: "saved", key };
}

function markerPrefixLength(text, marker) {
  for (let size = Math.min(text.length, marker.length - 1); size > 0; size--) {
    if (text.endsWith(marker.slice(0, size))) return size;
  }
  return 0;
}

function createPromptInput(source, rejectInput) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let pasting = false;
  let failed = false;
  const reject = (code = "invalid-input") => {
    failed = true;
    buffer = "";
    rejectInput(new CredentialFlowError(code));
  };
  const input = new Transform({
    transform(chunk, _encoding, callback) {
      if (failed) { callback(); return; }
      buffer += decoder.write(chunk);
      if (buffer.includes("\x03")) { reject("cancelled"); callback(); return; }
      const forwarded = [];
      while (buffer) {
        const marker = pasting ? "\x1b[201~" : "\x1b[200~";
        const index = buffer.indexOf(marker);
        if (index < 0) {
          if (pasting) break;
          const keep = markerPrefixLength(buffer, marker);
          forwarded.push(buffer.slice(0, buffer.length - keep));
          buffer = buffer.slice(buffer.length - keep);
          break;
        }
        const text = buffer.slice(0, index);
        if (pasting && hasLineBreak(text)) { reject(); callback(); return; }
        forwarded.push(text);
        buffer = buffer.slice(index + marker.length);
        pasting = !pasting;
      }
      const text = forwarded.join("");
      // Check the whole input event before readline can submit or echo its first line.
      if (hasLineBreak(text.replace(/(?:\r\n|[\r\n])$/, ""))) reject();
      else input.push(text);
      callback();
    },
    flush(callback) {
      if (!failed && (pasting || buffer || decoder.end())) reject();
      callback();
    },
  });
  input.setRawMode = (mode) => source.setRawMode?.(mode);
  Object.defineProperty(input, "isRaw", { get: () => source.isRaw });
  return input;
}

async function main(options) {
  if (options.action === "describe") {
    return { schemaVersion: 1, actions: ["edit", "check", "verify", "inspect"],
      servers: serverGroups, groups, guidance };
  }
  if (options.action === "help") {
    console.log("Raven credentials: no action means interactive setup; omit --servers to offer all integrations.");
    console.log("edit [--servers id,...] [--fields KEY,...]: edit selected groups or repair named fields; never contacts providers.");
    console.log("Optional fields are offered during initial setup. Enter keeps a stored value or skips an unset optional field.");
    console.log(":clear stores an empty value. Clearing a required field leaves the server unready.");
    console.log("Aliases and explicit shell/client environment values remain active; clearing one key does not clear other keys.");
    console.log("inspect / --verify: inspect stored key names and set/cleared status only; no secrets or network calls.");
    console.log("check --servers id,...: validate effective settings without contacting providers; exit 2 if invalid.");
    console.log("verify --servers id,...: bounded read-only MCP/provider checks; no writes, scans, or browser sign-in; exit 2 if unverified.");
    console.log("--import-env [file]: explicitly import a legacy file into the OS store; stored values win. Never deletes the file.");
    console.log("--set NAME: prompt for any setting; --unset NAME: remove one stored setting; --clear: confirm removal of all stored settings.");
    console.log("Windows and macOS use encrypted stores. Linux uses explicit environment variables only; no plaintext file is read automatically.");
    console.log("Ctrl+C, EOF, or closing the terminal cancels without saving. No client configuration is changed.");
    console.log("Multiline paste is rejected before submission and cancels setup without saving; enter one line per setting.");
    return null;
  }
  if (options.action === "inspect") return (await credentialStore()).inspect();
  const store = await credentialStore();
  if (!["check", "verify"].includes(options.action) && !["win32", "darwin"].includes(process.platform)) {
    throw new CredentialFlowError("credential-store-unsupported");
  }
  if (options.action === "import") return store.import(options.path);
  if (options.action === "unset") {
    const { stored } = store.read();
    const removed = Object.hasOwn(stored, options.key);
    if (removed) { delete stored[options.key]; store.write(stored, [options.key]); }
    return { schemaVersion: 1, status: "removed", key: options.key, removed };
  }
  const selected = options.servers ? selection(options.servers)
    : { servers: Object.keys(serverGroups), groups: Object.keys(groups) };
  if (["check", "verify"].includes(options.action)) {
    const { stored, defaults } = store.read();
    const effective = { ...defaults, ...stored, ...process.env };
    if (options.action === "verify") {
      return { schemaVersion: 1, results: await verifyServers(selected.servers, connectServer, effective) };
    }
    return {
      schemaVersion: 1,
      errors: validateFields(effective, selected.groups),
      environmentKeys: selected.groups.flatMap((id) => groups[id]).map((item) => item.key)
        .filter((key) => Object.hasOwn(process.env, key)),
    };
  }
  if (!["edit", "set", "clear"].includes(options.action)) throw new CredentialFlowError("invalid-arguments");
  if (!["win32", "darwin"].includes(process.platform)) throw new CredentialFlowError("credential-store-unsupported");
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new CredentialFlowError("interactive-terminal-required");
  console.log(options.fields ? "Raven field repair: only named fields and invalid dependencies are prompted."
    : "Raven credential setup: optional fields are offered for new or incomplete selected groups.");
  console.log("Enter keeps a stored value or skips an unset optional field; :clear stores an empty value.");
  console.log("Clearing a required field saves it as cleared and leaves that server unready. Aliases remain active.");
  console.log("Ctrl+C, EOF, or closing this terminal cancels without saving. No providers or client configurations are changed.");
  if (!options.servers) console.log("All integrations are offered; blank fields skip an unconfigured integration. Use --servers to limit setup.");
  for (const id of selected.groups) console.log(`${id}: ${guidance[id]}`);
  const overrides = selected.groups.flatMap((id) => groups[id]).map((item) => item.key)
    .filter((key) => Object.hasOwn(process.env, key));
  if (overrides.length) console.log(`Environment overrides remain active for: ${overrides.join(", ")}. Editing stored values cannot replace these; check the client launch environment if verification still fails.`);
  let muted = false;
  const output = new Writable({ write(chunk, encoding, callback) {
    if (!muted) process.stdout.write(chunk, encoding);
    callback();
  } });
  let cancel;
  let inputFailure;
  const input = createPromptInput(process.stdin, (error) => {
    inputFailure = error;
    cancel?.(error);
    rl.close();
  });
  const rl = createInterface({ input, output, terminal: true, historySize: 0 });
  let closed = false;
  rl.on("close", () => { closed = true; cancel?.(new CredentialFlowError("cancelled")); });
  rl.on("SIGINT", () => rl.close());
  const cancelEntry = () => rl.close();
  process.once("SIGHUP", cancelEntry);
  process.once("SIGTERM", cancelEntry);
  process.stdout.write("\x1b[?2004h");
  process.stdin.pipe(input);
  try {
    const ask = (item) => new Promise((resolveAnswer, reject) => {
      if (closed) { reject(inputFailure ?? new CredentialFlowError("cancelled")); return; }
      cancel = reject;
      const requirement = item.required ? "required for selected setup" : "optional";
      const conditions = item.requiredWith?.length ? "; required with " + item.requiredWith.join("/") : "";
      const hint = item.hint ? "; " + item.hint : "";
      const secretHint = item.secret ? "; hidden" : "";
      const prompt = item.confirmation ? `${item.key}: `
        : `${item.key} (${requirement}${conditions}${hint}${secretHint}): `;
      rl.question(prompt, (answer) => {
        muted = false;
        cancel = undefined;
        if (item.secret) process.stdout.write("\n");
        resolveAnswer(answer);
      });
      muted = item.secret;
    });
    if (options.action === "clear") {
      const answer = await ask({ key: "Type yes to remove ALL stored Raven settings", confirmation: true });
      if (answer.trim().toLowerCase() !== "yes") throw new CredentialFlowError("cancelled");
      return { schemaVersion: 1, status: "cleared", removed: store.clear() };
    }
    if (options.action === "set") {
      return await setCredential({ key: options.key, store: {
        ...store,
        notify() { console.log("Line breaks are not supported; please enter this setting again."); },
      }, ask });
    }
    return await editCredentials({
      servers: options.servers, fields: options.fields, environment: process.env, store: {
        ...store,
        notify(errors) { for (const error of errors) console.log(`${error.key}: ${error.code}; please correct this field.`); },
      },
      ask,
    });
  } finally {
    rl.close();
    process.stdin.unpipe(input);
    input.destroy();
    process.stdin.pause();
    process.stdout.write("\x1b[?2004l");
    process.off("SIGHUP", cancelEntry);
    process.off("SIGTERM", cancelEntry);
  }
}

export async function runCredentialCli(argv = process.argv.slice(2)) {
  let resultPath;
  try {
    const options = parseOptions(argv);
    if (options["result-file"]) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) throw new CredentialFlowError("interactive-terminal-required");
      if (existsSync(options["result-file"])) throw new CredentialFlowError("result-file-exists");
      resultPath = options["result-file"];
    }
    const result = await main(options);
    if (result === null) return;
    if (resultPath) atomicWrite(resultPath, JSON.stringify(result));
    console.log(JSON.stringify(result));
    if (result.results && Object.values(result.results).some((entry) => entry.status !== "authenticated")) process.exitCode = 2;
    if (result.errors?.length) process.exitCode = 2;
    if (result.exitCode) process.exitCode = result.exitCode;
  } catch (error) {
    const code = error instanceof CredentialFlowError || error.code === "credential-store-busy"
      ? error.code : "credential-store-unreadable";
    const failedKeys = Array.isArray(error.failedKeys) ? error.failedKeys.filter((key) => /^[A-Z][A-Z0-9_]*$/.test(key)) : [];
    if (resultPath) atomicWrite(resultPath, JSON.stringify({ schemaVersion: 1, error: code }));
    console.log(JSON.stringify({ schemaVersion: 1, error: code, ...(failedKeys.length ? { failedKeys } : {}) }));
    process.exitCode = code === "invalid-arguments" ? 2 : 1;
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? "")).href) await runCredentialCli();

export { statuses };
