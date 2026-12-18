import { PiScrubber } from "@nrs/auth";
import type { KubeObject } from "./openshift-client.js";

const SENSITIVE_ENV_NAME = /pass|secret|token|key|credential|auth|private|cert|dsn|conn/i;
/** Field names whose string values are credentials, e.g. ConfigMap data.password or data.api_key. */
const SENSITIVE_FIELD = /pass|secret|token|api[-_.]?key|access[-_.]?key|private[-_.]?key|credential|auth|dsn|conn(ection)?[-_.]?str/i;
/** Fields that only name or locate a credential (secretName, secretKeyRef, passwordFile, …). */
const REFERENCE_FIELD = /(name|ref|path|file|type|kind|mode|seconds)$/i;
/**
 * Key material: data keys such as `tls.key`, and a bare `key` only under TLS or data
 * maps (Route spec.tls.key, ConfigMap data.key). Elsewhere `key` names something,
 * e.g. tolerations[].key, matchExpressions[].key, secretKeyRef.key, items[].key.
 */
const DOTTED_KEY_FIELD = /.\.key$/i;
const KEY_MATERIAL_PARENT = /^(tls|data|stringData)$/i;
const PRIVATE_KEY_BLOCK = /-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----[\s\S]*?(?:-----END \1PRIVATE KEY-----|$)/g;
/** Userinfo in URLs, up to the last `@` before the host: postgresql://app:p@ss@db:5432, https://user:token@github.com/… */
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/]*@/gi;
/** Command-line flags that carry a credential: --password x, --token=x. */
const ARG_FLAG = /^--?([A-Za-z][\w.-]*)(?:=(.*))?$/s;
const ARG_LIST_FIELDS = new Set(["command", "args"]);
const DROPPED_ANNOTATIONS = ["kubectl.kubernetes.io/last-applied-configuration", "openshift.io/requester"];
export const REDACTED = "[REDACTED]";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Replace PEM private keys and URL credentials anywhere in text (PiScrubber recognises neither). */
export function redactSecrets(text: string): string {
  return text.replace(PRIVATE_KEY_BLOCK, REDACTED).replace(URL_USERINFO, `$1${REDACTED}@`);
}

function isSensitiveField(key: string, parent: string | undefined): boolean {
  if (DOTTED_KEY_FIELD.test(key)) return true;
  if (key.toLowerCase() === "key") return parent !== undefined && KEY_MATERIAL_PARENT.test(parent);
  return SENSITIVE_FIELD.test(key) && !REFERENCE_FIELD.test(key);
}

/** Redact the value after a credential flag (--password x) or inside it (--token=x). */
function redactArgs(args: unknown[]): unknown[] {
  let redactNext = false;
  return args.map((arg) => {
    if (typeof arg !== "string") return walk(arg);
    if (redactNext) {
      redactNext = false;
      if (!arg.startsWith("-")) return REDACTED;
    }
    const flag = ARG_FLAG.exec(arg);
    if (flag && isSensitiveField(flag[1]!, undefined)) {
      if (flag[2] === undefined) redactNext = true;
      else return `${arg.slice(0, arg.length - flag[2].length)}${REDACTED}`;
    }
    return redactSecrets(arg);
  });
}

/** { name, value } lists: env, Template parameters, buildArgs, Tekton params, probe httpHeaders, … */
function isSensitiveNameValue(value: Record<string, unknown>): boolean {
  return typeof value["name"] === "string" && "value" in value && SENSITIVE_ENV_NAME.test(value["name"]);
}

/**
 * Deep-copy a Kubernetes object, removing noise (managedFields, last-applied
 * snapshots), credential-like field and environment values, and private keys.
 */
export function sanitizeObject<T>(value: T): T {
  return walk(value) as T;
}

/**
 * Secrets embedded in other objects (Template objects, List items) keep only
 * their identity; their payload fields are dropped wholesale.
 */
function redactEmbeddedSecret(secret: Record<string, unknown>): Record<string, unknown> {
  const metadata = isRecord(secret["metadata"]) ? secret["metadata"] : {};
  return {
    apiVersion: secret["apiVersion"],
    kind: secret["kind"],
    metadata: { name: metadata["name"], namespace: metadata["namespace"] },
    type: secret["type"],
    content: REDACTED,
  };
}

function walk(value: unknown, parent?: string): unknown {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => walk(item, parent));
  if (!isRecord(value)) return value;
  if (typeof value["kind"] === "string" && value["kind"].toLowerCase() === "secret") return redactEmbeddedSecret(value);
  const redactValue = isSensitiveNameValue(value);
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "managedFields") continue;
    if ((redactValue && key === "value") || (typeof child === "string" && isSensitiveField(key, parent))) {
      out[key] = REDACTED;
      continue;
    }
    if (ARG_LIST_FIELDS.has(key) && Array.isArray(child)) {
      out[key] = redactArgs(child);
      continue;
    }
    if (key === "annotations" && isRecord(child)) {
      out[key] = walk(Object.fromEntries(Object.entries(child).filter(([name]) => !DROPPED_ANNOTATIONS.includes(name))), key);
      continue;
    }
    out[key] = walk(child, key);
  }
  return out;
}

interface ContainerStatus {
  name?: string;
  image?: string;
  imageID?: string;
  ready?: boolean;
  restartCount?: number;
}

/** Compact pod view focused on what is needed to map an image to a workload. */
export function summarizePod(pod: KubeObject) {
  const metadata = (pod.metadata ?? {}) as KubeObject["metadata"] & Record<string, unknown>;
  const spec = isRecord(pod["spec"]) ? pod["spec"] : {};
  const status = isRecord(pod["status"]) ? pod["status"] : {};
  const statuses = [
    ...((status["initContainerStatuses"] as ContainerStatus[] | undefined) ?? []),
    ...((status["containerStatuses"] as ContainerStatus[] | undefined) ?? []),
    ...((status["ephemeralContainerStatuses"] as ContainerStatus[] | undefined) ?? []),
  ];
  const specContainers = [
    ...((spec["initContainers"] as { name?: string; image?: string }[] | undefined) ?? []),
    ...((spec["containers"] as { name?: string; image?: string }[] | undefined) ?? []),
    ...((spec["ephemeralContainers"] as { name?: string; image?: string }[] | undefined) ?? []),
  ];
  return {
    name: metadata?.name,
    namespace: metadata?.namespace,
    phase: status["phase"],
    node: spec["nodeName"],
    startTime: status["startTime"],
    labels: walk(metadata?.labels ?? {}, "labels"),
    owners: (metadata?.ownerReferences ?? []).map((o) => ({ kind: o.kind, name: o.name })),
    containers: specContainers.map((c) => {
      const s = statuses.find((st) => st.name === c.name);
      return {
        name: c.name,
        image: c.image,
        imageID: s?.imageID,
        ready: s?.ready,
        restartCount: s?.restartCount,
      };
    }),
  };
}

/** True when the pod runs an image whose reference or resolved digest contains `needle`. */
export function podUsesImage(pod: KubeObject, needle: string): boolean {
  return summarizePod(pod).containers.some(
    (c) => (c.image ?? "").includes(needle) || (c.imageID ?? "").includes(needle),
  );
}

/** Compact event view, newest first when sorted by `last`. */
export function summarizeEvent(event: KubeObject) {
  const involved = isRecord(event["involvedObject"]) ? event["involvedObject"] : {};
  const metadata = event.metadata as Record<string, unknown> | undefined;
  const series = isRecord(event["series"]) ? event["series"] : {};
  const last = event["lastTimestamp"] ?? series["lastObservedTime"] ?? event["eventTime"] ?? metadata?.["creationTimestamp"];
  return {
    type: event["type"],
    reason: event["reason"],
    message: event["message"],
    object: `${String(involved["kind"] ?? "?")}/${String(involved["name"] ?? "?")}`,
    count: event["count"],
    last: last instanceof Date ? last.toISOString() : (last as string | undefined),
  };
}

const pi = new PiScrubber();

// Cluster-generated identifiers, keyed by the field that contains them. Scrubbing
// them corrupts names such as "app-5d6b1bbf5c-x" or 10-digit pod-template hashes
// that resemble phone numbers. Matching on the parent field keeps user-controlled
// payloads (ConfigMap data, annotations, …) scrubbed even when keys collide.
const IDENTIFIER_FIELDS = new Map<string, Set<string>>([
  ["", new Set(["image"])],
  ["metadata", new Set(["name", "generateName", "namespace", "uid", "resourceVersion"])],
  ["ownerReferences", new Set(["kind", "name", "uid"])],
  ["owners", new Set(["kind", "name"])],
  ["spec", new Set(["nodeName"])],
  ["labels", new Set(["pod-template-hash", "controller-revision-hash", "statefulset.kubernetes.io/pod-name"])],
  ["pods", new Set(["name", "namespace", "node"])],
  ["matches", new Set(["name", "namespace", "node"])],
  ["projects", new Set(["name"])],
  ["events", new Set(["object"])],
  ...["containers", "initContainers", "ephemeralContainers"].map(
    (field) => [field, new Set(["name", "image", "imageID"])] as const,
  ),
  ...["containerStatuses", "initContainerStatuses", "ephemeralContainerStatuses"].map(
    (field) => [field, new Set(["name", "image", "imageID", "containerID"])] as const,
  ),
]);

export function scrubText(text: string): string {
  return pi.scrubText(redactSecrets(text));
}

/** Scrub PI from string values only, so keys and JSON structure stay intact. */
export function scrubStructured(value: unknown, parent = "", key?: string): unknown {
  if (typeof value === "string") {
    return key !== undefined && IDENTIFIER_FIELDS.get(parent)?.has(key) ? value : scrubText(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => scrubStructured(item, parent, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubStructured(v, key ?? "", k)]));
  }
  return value;
}
