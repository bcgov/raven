/**
 * Guardrails applied before any request reaches the cluster. They narrow what
 * the model can ask for; the OpenShift identity's RBAC remains the real
 * enforcement boundary.
 */

/** API groups whose objects expose credentials, authorization or identity data. */
const DENIED_GROUPS = new Set([
  "rbac.authorization.k8s.io",
  "authorization.openshift.io",
  "authentication.k8s.io",
  "oauth.openshift.io",
  "user.openshift.io",
  "security.openshift.io",
]);

/** Kinds denied in every API group (core Secrets/ServiceAccounts and look-alike CRDs). */
const DENIED_KINDS = new Set(["secret", "serviceaccount"]);

const DNS_SUBDOMAIN = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
/** Generic object names: also allows ImageStreamTag "api:latest" and ImageStreamImage "api@sha256:…". */
const RESOURCE_NAME = /^[A-Za-z0-9][-A-Za-z0-9._:@]*$/;
const API_VERSION = /^([a-z0-9]([-a-z0-9.]*[a-z0-9])?\/)?v[0-9]+((alpha|beta)[0-9]+)?$/;
const KIND = /^[A-Z][A-Za-z0-9]*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REPOSITORY_DIGEST = /^(?:[A-Za-z0-9._:/-]+)@(sha256:[0-9a-f]{64})$/;

export function isValidName(value: string): boolean {
  return value.length <= 253 && DNS_SUBDOMAIN.test(value);
}

/** Path-segment-safe name for any kind; never contains "/", "%", ".." or whitespace. */
export function isValidResourceName(value: string): boolean {
  return value.length <= 253 && RESOURCE_NAME.test(value) && !value.includes("..");
}

export function isValidNamespace(value: string): boolean {
  return value.length <= 63 && DNS_LABEL.test(value);
}

export function isValidApiVersion(value: string): boolean {
  return value.length <= 253 && API_VERSION.test(value);
}

export function isValidKind(value: string): boolean {
  return value.length <= 63 && KIND.test(value);
}

export function parseImageDigest(value: string): string {
  const digest = DIGEST.test(value) ? value : REPOSITORY_DIGEST.exec(value)?.[1];
  if (!digest) {
    throw new Error(
      `Image '${value}' is not digest-pinned. Use sha256:<64 lowercase hex> or repository@sha256:<64 lowercase hex>.`,
    );
  }
  return digest;
}

/**
 * Pin the container's current repository to a digest. A repository in `image`
 * must match the current one, so a write cannot switch to another registry.
 */
export function imageAtDigest(currentImage: string, image: string): string {
  const digest = parseImageDigest(image);
  const at = currentImage.indexOf("@");
  const tag = currentImage.lastIndexOf(":");
  const slash = currentImage.lastIndexOf("/");
  const repository = at >= 0 ? currentImage.slice(0, at) : tag > slash ? currentImage.slice(0, tag) : currentImage;
  if (!repository) throw new Error(`Cannot infer a repository from current image '${currentImage}'.`);
  if (REPOSITORY_DIGEST.test(image)) {
    const requested = image.slice(0, image.lastIndexOf("@"));
    if (requested !== repository) {
      throw new Error(
        `Image repository '${requested}' does not match the container's current repository '${repository}'. ` +
          "Only a new digest of the current repository can be deployed.",
      );
    }
  }
  return `${repository}@${digest}`;
}

/** Throw when a kind is outside the read surface this server will expose. */
export function assertAllowedKind(apiVersion: string, kind: string): void {
  const group = apiVersion.includes("/") ? apiVersion.slice(0, apiVersion.indexOf("/")) : "";
  if (DENIED_GROUPS.has(group) || DENIED_KINDS.has(kind.toLowerCase())) {
    throw new Error(
      `Access to ${kind} (${apiVersion}) is blocked by RAVEN: credential, RBAC and identity resources are never exposed.`,
    );
  }
}

/**
 * Parse OPENSHIFT_ALLOWED_NAMESPACES. Returns undefined only when the variable
 * is absent; a set-but-blank value is refused rather than treated as "all".
 * The stdio entry point refuses to start without an allowlist (requireAllowedNamespaces).
 */
export function allowedNamespaces(raw = process.env["OPENSHIFT_ALLOWED_NAMESPACES"]): string[] | undefined {
  if (raw === undefined) return undefined;
  const list = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
  if (list.length === 0) {
    throw new Error("OPENSHIFT_ALLOWED_NAMESPACES is set but lists no namespaces; name at least one project.");
  }
  const invalid = list.filter((ns) => !isValidNamespace(ns));
  if (invalid.length) {
    throw new Error(`OPENSHIFT_ALLOWED_NAMESPACES contains invalid namespace(s): ${invalid.join(", ")}`);
  }
  return list;
}

/** Startup guard: the server only runs with a non-empty, valid namespace allowlist. */
export function requireAllowedNamespaces(raw = process.env["OPENSHIFT_ALLOWED_NAMESPACES"]): string[] {
  const list = allowedNamespaces(raw);
  if (!list) {
    throw new Error(
      "OPENSHIFT_ALLOWED_NAMESPACES is required. Set it to the comma-separated OpenShift projects this server may read " +
        "(for example in ~/.raven/.env: OPENSHIFT_ALLOWED_NAMESPACES=abc123-dev,abc123-test).",
    );
  }
  return list;
}

/**
 * Validate a requested namespace against the allowlist. When an allowlist is
 * configured, a namespace is mandatory so cluster-wide reads cannot bypass it.
 */
export function resolveNamespace(requested: string | undefined, allowed = allowedNamespaces()): string | undefined {
  if (!allowed) return requested;
  if (!requested) {
    throw new Error(
      `A namespace is required because OPENSHIFT_ALLOWED_NAMESPACES is set. Allowed: ${allowed.join(", ")}`,
    );
  }
  if (!allowed.includes(requested)) {
    throw new Error(`Namespace '${requested}' is not in OPENSHIFT_ALLOWED_NAMESPACES.`);
  }
  return requested;
}
