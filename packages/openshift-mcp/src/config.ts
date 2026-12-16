import { homedir } from "node:os";
import { resolve, sep } from "node:path";
import { allowedNamespaces } from "./policy.js";

export const WRITE_TOOLSETS = ["rollout", "scale"] as const;
export type OpenShiftWriteToolset = (typeof WRITE_TOOLSETS)[number];

export interface OpenShiftWriteConfig {
  enabled: boolean;
  toolsets: ReadonlySet<OpenShiftWriteToolset>;
  allowedNamespaces: readonly string[];
  allowedClusterHosts?: readonly string[];
  deniedKinds: ReadonlySet<string>;
  maxReplicas?: number;
  confirmationTtlMs: number;
  auditDir?: string;
}

const FIXED_DENIED_KINDS = [
  "Namespace",
  "Project",
  "Secret",
  "Role",
  "RoleBinding",
  "ClusterRole",
  "ClusterRoleBinding",
  "CustomResourceDefinition",
  "SecurityContextConstraints",
  "ServiceAccount",
  "TokenReview",
  "SubjectAccessReview",
  "SelfSubjectAccessReview",
  "SelfSubjectRulesReview",
  "LocalSubjectAccessReview",
  "MutatingWebhookConfiguration",
  "ValidatingWebhookConfiguration",
  "ValidatingAdmissionPolicy",
  "ValidatingAdmissionPolicyBinding",
  "OAuthAccessToken",
  "OAuthAuthorizeToken",
];

const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i;
const KIND_NAME = /^[A-Z][A-Za-z0-9]*$/;

function listSetting(raw: string | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  return [...new Set(raw.split(",").map((item) => item.trim()).filter(Boolean))];
}

function exactTrue(raw: string | undefined): boolean {
  return raw === "true";
}

function positiveInteger(name: string, raw: string | undefined, maximum?: number): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${name} must be a positive integer.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || (maximum !== undefined && value > maximum)) {
    throw new Error(`${name} must be between 1 and ${maximum ?? Number.MAX_SAFE_INTEGER}.`);
  }
  return value;
}

function parseToolsets(raw: string | undefined): ReadonlySet<OpenShiftWriteToolset> {
  const requested = listSetting(raw);
  const unknown = requested.filter((item) => !WRITE_TOOLSETS.includes(item as OpenShiftWriteToolset));
  if (unknown.length) {
    throw new Error(
      `OPENSHIFT_WRITE_TOOLSETS contains unknown toolset(s): ${unknown.join(", ")}. ` +
        `Allowed: ${WRITE_TOOLSETS.join(", ")}.`,
    );
  }
  return new Set(requested as OpenShiftWriteToolset[]);
}

function parseHosts(raw: string | undefined): readonly string[] | undefined {
  const hosts = listSetting(raw);
  if (!hosts.length) return undefined;
  const invalid = hosts.filter((host) => !HOST_NAME.test(host) || host.includes(".."));
  if (invalid.length) {
    throw new Error(
      `OPENSHIFT_ALLOWED_CLUSTER_HOSTS must contain exact HTTPS host names without schemes, paths, wildcards, or ports. ` +
        `Invalid: ${invalid.join(", ")}`,
    );
  }
  return [...new Set(hosts.map((host) => host.toLowerCase()))];
}

function parseDeniedKinds(raw: string | undefined): ReadonlySet<string> {
  const additions = listSetting(raw);
  const invalid = additions.filter((kind) => !KIND_NAME.test(kind));
  if (invalid.length) {
    throw new Error(`OPENSHIFT_DENIED_KINDS contains invalid Kubernetes kind name(s): ${invalid.join(", ")}`);
  }
  return new Set([...FIXED_DENIED_KINDS, ...additions].map((kind) => kind.toLowerCase()));
}

function resolveConfiguredPath(value: string | undefined): string | undefined {
  if (!value?.trim()) return undefined;
  const trimmed = value.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith(`~${sep}`) || trimmed.startsWith("~/")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

export function loadOpenShiftWriteConfig(env = process.env): OpenShiftWriteConfig {
  const ttlSeconds = positiveInteger("OPENSHIFT_CONFIRM_TTL_SECONDS", env["OPENSHIFT_CONFIRM_TTL_SECONDS"], 300) ?? 300;
  return {
    enabled: exactTrue(env["OPENSHIFT_WRITE_ENABLED"]),
    toolsets: parseToolsets(env["OPENSHIFT_WRITE_TOOLSETS"]),
    allowedNamespaces: allowedNamespaces(env["OPENSHIFT_ALLOWED_NAMESPACES"]) ?? [],
    allowedClusterHosts: parseHosts(env["OPENSHIFT_ALLOWED_CLUSTER_HOSTS"]),
    deniedKinds: parseDeniedKinds(env["OPENSHIFT_DENIED_KINDS"]),
    maxReplicas: positiveInteger("OPENSHIFT_MAX_REPLICAS", env["OPENSHIFT_MAX_REPLICAS"]),
    confirmationTtlMs: ttlSeconds * 1_000,
    auditDir: resolveConfiguredPath(env["RAVEN_OPENSHIFT_AUDIT_DIR"]),
  };
}

export function isWriteToolsetEnabled(
  config: OpenShiftWriteConfig,
  toolset: OpenShiftWriteToolset,
): boolean {
  return config.toolsets.has(toolset);
}

export function assertWritesEnabled(config: OpenShiftWriteConfig): void {
  if (!config.enabled) {
    throw new Error(
      "OpenShift writes are disabled. Set OPENSHIFT_WRITE_ENABLED=true only after the applicable workload STRA/PIA review.",
    );
  }
  if (!config.allowedNamespaces.length) {
    throw new Error("OpenShift writes require a non-empty OPENSHIFT_ALLOWED_NAMESPACES allow-list.");
  }
}

export function assertToolsetEnabled(config: OpenShiftWriteConfig, toolset: OpenShiftWriteToolset): void {
  assertWritesEnabled(config);
  if (!config.toolsets.has(toolset)) {
    throw new Error(`OpenShift write toolset '${toolset}' is not enabled in OPENSHIFT_WRITE_TOOLSETS.`);
  }
}

export function assertAllowedWriteKind(
  apiVersion: string,
  kind: string,
  config: OpenShiftWriteConfig,
): void {
  if (config.deniedKinds.has(kind.toLowerCase())) {
    throw new Error(`${kind} is denied by the OpenShift write policy.`);
  }
  if (!["Deployment", "DeploymentConfig", "StatefulSet", "ImageStreamTag", "ImageStreamImage"].includes(kind)) {
    throw new Error(
      `${kind} (${apiVersion}) is not an approved OpenShift write kind. This server exposes only purpose-specific write tools.`,
    );
  }
}

export function assertAllowedClusterHost(config: OpenShiftWriteConfig, server: string): URL {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    throw new Error("The active kubeconfig cluster server is not a valid URL.");
  }
  if (url.protocol !== "https:") {
    throw new Error(`OpenShift writes require an HTTPS API server; active cluster uses ${url.protocol}`);
  }
  if (config.allowedClusterHosts && !config.allowedClusterHosts.includes(url.hostname.toLowerCase())) {
    throw new Error(
      `Active OpenShift API host '${url.hostname}' is not in OPENSHIFT_ALLOWED_CLUSTER_HOSTS. ` +
        "Set the exact approved hostname before writing.",
    );
  }
  return url;
}
