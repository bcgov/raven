import { ApiException } from "@kubernetes/client-node";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { OpenShiftWriteConfig } from "./config.js";
import { assertAllowedWriteKind } from "./config.js";
import type { KubeObject, OpenShiftReader, OpenShiftWriter } from "./openshift-client.js";
import { imageAtDigest, isValidName, parseImageDigest } from "./policy.js";
import type { RollbackStep, WriteGuard, WritePlan, WriteTarget } from "./write-guard.js";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type Run = (fn: () => Promise<unknown>) => Promise<ToolResult>;
type WorkloadKind = "Deployment" | "DeploymentConfig" | "StatefulSet";

interface RegisterWriteToolsOptions {
  server: McpServer;
  config: OpenShiftWriteConfig;
  guard: () => WriteGuard;
  reader: () => OpenShiftReader;
  writer: () => OpenShiftWriter;
  run: Run;
}

const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: true } as const;
const DESTRUCTIVE_WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true, idempotentHint: true } as const;
const NON_IDEMPOTENT_WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
} as const;
const READ_ONLY = { readOnlyHint: true } as const;

const namespaceSchema = z.string().min(1).max(63);
const resourceNameSchema = z.string().refine(isValidName, "must be a valid Kubernetes name");
const digestSchema = z.string().refine(
  (value) => {
    try {
      parseImageDigest(value);
      return true;
    } catch {
      return false;
    }
  },
  "must be sha256:<64 lowercase hex> or <current repository>@sha256:<64 lowercase hex>",
);
const dryRunSchema = z.boolean().default(true).describe("Server-side dry run by default; true never changes the cluster");
const confirmSchema = z.string().optional().describe("Single-use confirmation token returned by the matching dry run");
const workloadKindSchema = z.enum(["Deployment", "DeploymentConfig"]);

function clone<T>(value: T): T {
  return structuredClone(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function workloadVersion(kind: WorkloadKind): { apiVersion: string; kind: WorkloadKind } {
  if (kind === "Deployment" || kind === "StatefulSet") return { apiVersion: "apps/v1", kind };
  return { apiVersion: "apps.openshift.io/v1", kind };
}

async function listAll(
  writer: OpenShiftReader,
  apiVersion: string,
  kind: string,
  namespace: string,
): Promise<KubeObject[]> {
  const items: KubeObject[] = [];
  let continueToken: string | undefined;
  const maximum = 5_000;
  do {
    const page = await writer.list(apiVersion, kind, {
      namespace,
      limit: Math.min(500, maximum - items.length),
      continueToken,
    });
    items.push(...page.items);
    if (continueToken && page.continueToken === continueToken) {
      throw new Error(`${kind} listing returned the same continue token twice; refuse an incomplete safety scan.`);
    }
    continueToken = page.continueToken;
  } while (continueToken && items.length < maximum);
  if (continueToken) {
    throw new Error(
      `${kind} listing exceeded ${maximum} objects in namespace '${namespace}'; narrow the target or review the namespace safely.`,
    );
  }
  return items;
}

function target(apiVersion: string, kind: string, namespace: string, name: string): WriteTarget {
  return { apiVersion, kind, namespace, name };
}

function ensureNamespace(config: OpenShiftWriteConfig, namespace: string): void {
  if (!config.allowedNamespaces.includes(namespace)) {
    throw new Error(
      `Namespace '${namespace}' is not in OPENSHIFT_ALLOWED_NAMESPACES. Allowed: ${config.allowedNamespaces.join(", ")}`,
    );
  }
}

function ensureKind(config: OpenShiftWriteConfig, apiVersion: string, kind: string): void {
  assertAllowedWriteKind(apiVersion, kind, config);
}

async function requireAccess(
  writer: OpenShiftWriter,
  requirement: {
    apiVersion: string;
    kind: string;
    namespace: string;
    verb: string;
    name?: string;
    subresource?: string;
  },
): Promise<void> {
  const review = await writer.access(requirement);
  if (!review.allowed) {
    throw new Error(
      `missing RBAC: ${review.verb} ${review.resource}` +
        (review.reason ? ` (${review.reason})` : "") +
        ". Add the minimum namespaced Role permission and retry.",
    );
  }
}

function containers(object: KubeObject): Record<string, unknown>[] {
  const spec = record(object["spec"]);
  const template = record(spec["template"]);
  const podSpec = record(template["spec"]);
  return (podSpec["containers"] as Record<string, unknown>[] | undefined) ?? [];
}

function updateContainerImage(object: KubeObject, container: string, image: string): KubeObject {
  const predicted = clone(object);
  const found = containers(predicted).find((item) => item["name"] === container);
  if (!found) throw new Error(`Container '${container}' does not exist on the selected workload.`);
  found["image"] = image;
  return predicted;
}

function workloadPatch(
  object: KubeObject,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  return {
    metadata: { resourceVersion: object.metadata?.resourceVersion },
    ...patch,
  };
}

function rollbackImageArgs(
  toolTarget: WriteTarget,
  container: string,
  currentImage: string,
): RollbackStep[] {
  try {
    parseImageDigest(currentImage);
  } catch {
    throw new Error(
      `Current container image '${currentImage}' is not digest-pinned, so RAVEN cannot produce a safe digest-based rollback. ` +
        "Pin the current image before requesting another change.",
    );
  }
  return [{
    name: "openshift_set_image",
    arguments: {
      namespace: toolTarget.namespace,
      kind: toolTarget.kind,
      name: toolTarget.name,
      container,
      image: currentImage,
      dryRun: true,
    },
  }];
}

function setImagePlan(args: {
  config: OpenShiftWriteConfig;
  writer: OpenShiftWriter;
  namespace: string;
  kind: "Deployment" | "DeploymentConfig";
  name: string;
  container: string;
  image: string;
}): Promise<WritePlan> {
  return (async () => {
    ensureNamespace(args.config, args.namespace);
    const { apiVersion, kind } = workloadVersion(args.kind);
    ensureKind(args.config, apiVersion, kind);
    await requireAccess(args.writer, {
      apiVersion,
      kind,
      namespace: args.namespace,
      name: args.name,
      verb: "get",
    });
    await requireAccess(args.writer, {
      apiVersion,
      kind,
      namespace: args.namespace,
      name: args.name,
      verb: "patch",
    });
    const before = await args.writer.get(apiVersion, kind, args.name, args.namespace);
    const found = containers(before).find((item) => item["name"] === args.container);
    if (!found || typeof found["image"] !== "string") {
      throw new Error(`Container '${args.container}' does not exist on ${kind}/${args.name}.`);
    }
    const desired = imageAtDigest(found["image"], args.image);
    const predicted = updateContainerImage(before, args.container, desired);
    const desiredPatch = workloadPatch(before, {
      spec: { template: { spec: { containers: containers(predicted) } } },
    });
    return {
      target: target(apiVersion, kind, args.namespace, args.name),
      operation: `set-image:${args.container}:${found["image"]}->${desired}`,
      verb: "patch",
      beforeObject: before,
      predictedObject: predicted,
      rollbackArgs: rollbackImageArgs(target(apiVersion, kind, args.namespace, args.name), args.container, found["image"]),
      apply: (dryRun) => args.writer.patch(apiVersion, kind, args.name, args.namespace, desiredPatch, dryRun),
    };
  })();
}

function imageStreamTagFromName(value: unknown): { namespace?: string; stream: string; digest: string } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const from = record(value);
  if (from["kind"] !== "ImageStreamImage" || typeof from["name"] !== "string") return undefined;
  const at = from["name"].lastIndexOf("@");
  if (at < 1) return undefined;
  const digest = parseImageDigest(from["name"].slice(at + 1));
  return {
    stream: from["name"].slice(0, at),
    digest,
    namespace: typeof from["namespace"] === "string" ? from["namespace"] : undefined,
  };
}

async function workloadsWithAutomaticImageTrigger(
  config: OpenShiftWriteConfig,
  writer: OpenShiftWriter,
  namespace: string,
  stream: string,
  tag: string,
): Promise<string[]> {
  const matches: string[] = [];
  for (const [apiVersion, kind] of [
    ["apps/v1", "Deployment"],
    ["apps.openshift.io/v1", "DeploymentConfig"],
  ] as const) {
    if (config.deniedKinds.has(kind.toLowerCase())) {
      throw new Error(
        `${kind} is denied by OPENSHIFT_DENIED_KINDS, so automatic-trigger safety cannot be evaluated; tag_image is refused.`,
      );
    }
    const items = await listAll(writer, apiVersion, kind, namespace);
    for (const item of items) {
      const spec = record(item["spec"]);
      const name = item.metadata?.name ?? "(unknown)";
      if (kind === "DeploymentConfig") {
        const triggers = (spec["triggers"] as unknown[] | undefined) ?? [];
        if (triggers.some((candidate) => {
          const trigger = record(candidate);
          const change = record(trigger["imageChangeParams"]);
          const from = record(change["from"]);
          return trigger["type"] === "ImageChange" &&
            change["automatic"] !== false &&
            from["kind"] === "ImageStreamTag" &&
            from["name"] === `${stream}:${tag}` &&
            (from["namespace"] === undefined || from["namespace"] === namespace);
        })) matches.push(`${kind}/${name}`);
      } else {
        const annotations = record(item.metadata?.annotations);
        const raw = annotations["image.openshift.io/triggers"];
        if (typeof raw !== "string") continue;
        try {
          const parsed = JSON.parse(raw) as unknown[];
          if (parsed.some((entry) => {
            const trigger = record(entry);
            const from = record(trigger["from"]);
            return from["kind"] === "ImageStreamTag" &&
              from["name"] === `${stream}:${tag}` &&
              (from["namespace"] === undefined || from["namespace"] === namespace);
          })) matches.push(`${kind}/${name}`);
        } catch {
          // A malformed OpenShift trigger annotation is fail-safe below.
          matches.push(`${kind}/${name} (malformed trigger annotation)`);
        }
      }
    }
  }
  return matches;
}

function tagImagePlan(args: {
  config: OpenShiftWriteConfig;
  writer: OpenShiftWriter;
  sourceNamespace: string;
  sourceImageStream: string;
  sourceDigest: string;
  targetNamespace: string;
  targetImageStream: string;
  targetTag: string;
  allowTriggeredRollout: boolean;
}): Promise<WritePlan> {
  return (async () => {
    ensureNamespace(args.config, args.sourceNamespace);
    ensureNamespace(args.config, args.targetNamespace);
    ensureKind(args.config, "image.openshift.io/v1", "ImageStreamTag");
    if (args.config.deniedKinds.has("imagestreamimage")) {
      throw new Error("ImageStreamImage is denied by OPENSHIFT_DENIED_KINDS; tag_image cannot verify its source digest.");
    }
    const digest = parseImageDigest(args.sourceDigest);
    const targetName = `${args.targetImageStream}:${args.targetTag}`;
    await requireAccess(args.writer, {
      apiVersion: "image.openshift.io/v1",
      kind: "ImageStreamTag",
      namespace: args.targetNamespace,
      name: targetName,
      verb: "patch",
    });
    await requireAccess(args.writer, {
      apiVersion: "image.openshift.io/v1",
      kind: "ImageStreamImage",
      namespace: args.sourceNamespace,
      name: `${args.sourceImageStream}@${digest}`,
      verb: "get",
    });
    const source = await args.writer.get(
      "image.openshift.io/v1",
      "ImageStreamImage",
      `${args.sourceImageStream}@${digest}`,
      args.sourceNamespace,
    );
    if (!source.metadata?.name) throw new Error(`Source digest ${digest} is not present in ${args.sourceNamespace}/${args.sourceImageStream}.`);

    for (const [apiVersion, kind] of [
      ["apps/v1", "Deployment"],
      ["apps.openshift.io/v1", "DeploymentConfig"],
    ] as const) {
      await requireAccess(args.writer, {
        apiVersion,
        kind,
        namespace: args.targetNamespace,
        verb: "list",
      });
    }
    const automatic = await workloadsWithAutomaticImageTrigger(
      args.config,
      args.writer,
      args.targetNamespace,
      args.targetImageStream,
      args.targetTag,
    );
    if (automatic.length && !args.allowTriggeredRollout) {
      throw new Error(
        `Tagging ${args.targetNamespace}/${targetName} would trigger automatic rollout(s): ${automatic.join(", ")}. ` +
          "Set allowTriggeredRollout=true only after explicit approval.",
      );
    }

    await requireAccess(args.writer, {
      apiVersion: "image.openshift.io/v1",
      kind: "ImageStreamTag",
      namespace: args.targetNamespace,
      name: targetName,
      verb: "get",
    });
    const before = await args.writer.get(
      "image.openshift.io/v1",
      "ImageStreamTag",
      targetName,
      args.targetNamespace,
    ).catch((error) => {
      if (error instanceof ApiException && error.code === 404) {
        throw new Error(
          `Target ImageStreamTag ${args.targetNamespace}/${targetName} does not exist. ` +
            "Create the tag first with an approved OpenShift workflow, then call openshift_tag_image after it has a resolved image and a digest-based rollback path.",
        );
      }
      throw error;
    });
    const oldFrom = imageStreamTagFromName(record(before["tag"])["from"]);
    const resolvedName = record(before["image"]).metadata;
    const resolvedDigest = typeof resolvedName === "object" && resolvedName !== null
      ? (record(resolvedName)["name"] as string | undefined)
      : undefined;
    const oldDigest = oldFrom?.digest ?? (resolvedDigest ? parseImageDigest(resolvedDigest) : undefined);
    if (!oldDigest) {
      throw new Error(
        `Target ImageStreamTag ${args.targetNamespace}/${targetName} has no resolved image digest, so a digest-based rollback cannot be constructed.`,
      );
    }
    const old = {
      stream: oldFrom?.stream ?? args.targetImageStream,
      namespace: oldFrom?.namespace ?? args.targetNamespace,
      digest: oldDigest,
    };
    const predicted = clone(before);
    predicted["tag"] = {
      ...record(predicted["tag"]),
      from: {
        kind: "ImageStreamImage",
        namespace: args.sourceNamespace,
        name: `${args.sourceImageStream}@${digest}`,
      },
    };
    const patch = workloadPatch(before, { tag: predicted["tag"] });
    const rollbackNamespace = old.namespace ?? args.targetNamespace;
    return {
      target: target("image.openshift.io/v1", "ImageStreamTag", args.targetNamespace, targetName),
      operation: `tag-image:${old.namespace ?? args.targetNamespace}/${old.stream}@${old.digest}->${args.sourceNamespace}/${args.sourceImageStream}@${digest}`,
      verb: "patch",
      beforeObject: before,
      predictedObject: predicted,
      rollbackArgs: [{
        name: "openshift_tag_image",
        arguments: {
          sourceNamespace: rollbackNamespace,
          sourceImageStream: old.stream,
          sourceDigest: old.digest,
          targetNamespace: args.targetNamespace,
          targetImageStream: args.targetImageStream,
          targetTag: args.targetTag,
          allowTriggeredRollout: automatic.length > 0,
          dryRun: true,
        },
      }],
      apply: (dryRun) => args.writer.patch(
        "image.openshift.io/v1",
        "ImageStreamTag",
        targetName,
        args.targetNamespace,
        patch,
        dryRun,
      ),
      access: [{
        apiVersion: "image.openshift.io/v1",
        kind: "ImageStreamImage",
        namespace: args.sourceNamespace,
        name: `${args.sourceImageStream}@${digest}`,
        verb: "get",
      }],
      summary: automatic.length ? { automaticTriggers: automatic, override: true } : { automaticTriggers: [] },
    };
  })();
}

function parseTriggerAnnotation(raw: unknown): unknown[] | undefined {
  if (raw === undefined) return [];
  if (typeof raw !== "string") throw new Error("The image.openshift.io/triggers annotation must be JSON.");
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) throw new Error("not an array");
    return value;
  } catch {
    throw new Error("The image.openshift.io/triggers annotation is malformed; refuse trigger changes.");
  }
}

function deploymentTriggerMode(
  active: unknown[],
  hasBackup: boolean,
): "manual" | "automatic" {
  if (!active.length) return hasBackup ? "manual" : "manual";
  const pausedStates = new Set(active.map((entry) => record(entry)["paused"] === true ? "manual" : "automatic"));
  if (pausedStates.size > 1) {
    throw new Error(
      "Deployment has a mixed set of paused and automatic image triggers; restore a uniform state before changing triggers.",
    );
  }
  return pausedStates.has("manual") ? "manual" : "automatic";
}

function setTriggersPlan(args: {
  config: OpenShiftWriteConfig;
  writer: OpenShiftWriter;
  namespace: string;
  kind: "Deployment" | "DeploymentConfig";
  name: string;
  mode: "manual" | "automatic";
  resumeIfPaused: boolean;
}): Promise<WritePlan> {
  return (async () => {
    ensureNamespace(args.config, args.namespace);
    const { apiVersion, kind } = workloadVersion(args.kind);
    ensureKind(args.config, apiVersion, kind);
    await requireAccess(args.writer, { apiVersion, kind, namespace: args.namespace, name: args.name, verb: "get" });
    await requireAccess(args.writer, { apiVersion, kind, namespace: args.namespace, name: args.name, verb: "patch" });
    const before = await args.writer.get(apiVersion, kind, args.name, args.namespace);
    const predicted = clone(before);
    const spec = record(predicted["spec"]);
    const beforePaused = spec["paused"] === true;
    let previousMode: "manual" | "automatic";
    let alreadyManualDeploymentTriggers = false;
    if (kind === "DeploymentConfig") {
      const triggers = (spec["triggers"] as Record<string, unknown>[] | undefined) ?? [];
      const imageTriggers = triggers.filter((trigger) => trigger["type"] === "ImageChange");
      if (!imageTriggers.length) throw new Error(`${kind}/${args.name} has no image triggers.`);
      const triggerModes = new Set(imageTriggers.map((trigger) =>
        record(trigger["imageChangeParams"])["automatic"] === true ? "automatic" : "manual",
      ));
      if (triggerModes.size > 1) {
        throw new Error(
          `${kind}/${args.name} has a mixed set of automatic and manual image triggers; restore a uniform state before changing triggers.`,
        );
      }
      previousMode = triggerModes.has("automatic") ? "automatic" : "manual";
      for (const trigger of imageTriggers) {
        const params = record(trigger["imageChangeParams"]);
        params["automatic"] = args.mode === "automatic";
      }
    } else {
      const metadata = record(predicted.metadata);
      const annotations = record(metadata["annotations"]);
      const active = parseTriggerAnnotation(annotations["image.openshift.io/triggers"]) ?? [];
      const backup = annotations["raven.openshift.io/image-triggers-backup"];
      previousMode = deploymentTriggerMode(active, backup !== undefined);
      alreadyManualDeploymentTriggers =
        args.mode === "manual" &&
        active.length > 0 &&
        previousMode === "manual";
      if (args.mode === "manual" && active.length && previousMode === "automatic") {
        annotations["image.openshift.io/triggers"] = JSON.stringify(
          active.map((entry) => ({ ...record(entry), paused: true })),
        );
      } else if (args.mode === "automatic" && active.length && previousMode === "manual") {
        annotations["image.openshift.io/triggers"] = JSON.stringify(
          active.map((entry) => ({ ...record(entry), paused: false })),
        );
      } else if (args.mode === "automatic" && !active.length) {
        const restored = parseTriggerAnnotation(backup);
        if (!restored?.length) {
          throw new Error(
            "Cannot restore automatic Deployment image triggers: no valid Raven trigger backup exists. " +
              "Use the original OpenShift trigger configuration explicitly.",
          );
        }
        annotations["image.openshift.io/triggers"] = JSON.stringify(
          restored.map((entry) => ({ ...record(entry), paused: false })),
        );
        delete annotations["raven.openshift.io/image-triggers-backup"];
      }
      metadata["annotations"] = annotations;
    }
    if (args.resumeIfPaused && beforePaused && !alreadyManualDeploymentTriggers) spec["paused"] = false;
    const afterPaused = spec["paused"] === true;
    const patch = workloadPatch(before, {
      spec: args.kind === "DeploymentConfig"
        ? { triggers: spec["triggers"], paused: spec["paused"] }
        : { paused: spec["paused"] },
      ...(args.kind === "Deployment"
        ? {
            metadata: {
              resourceVersion: before.metadata?.resourceVersion,
              annotations: {
                ...record(predicted.metadata?.annotations),
                ...(record(before.metadata?.annotations)["raven.openshift.io/image-triggers-backup"] !== undefined &&
                record(predicted.metadata?.annotations)["raven.openshift.io/image-triggers-backup"] === undefined
                  ? { "raven.openshift.io/image-triggers-backup": null }
                  : {}),
              },
            },
          }
        : {}),
    });
    const rollback: RollbackStep[] = previousMode === args.mode
      ? []
      : [{
          name: "openshift_set_triggers",
          arguments: {
            namespace: args.namespace,
            kind: args.kind,
            name: args.name,
            mode: previousMode,
            resumeIfPaused: false,
            dryRun: true,
          },
        }];
    if (beforePaused && beforePaused !== afterPaused) {
      rollback.push({
        name: "openshift_rollout_pause",
        arguments: { namespace: args.namespace, kind: args.kind, name: args.name, dryRun: true },
      });
    }
    return {
      target: target(apiVersion, kind, args.namespace, args.name),
      operation: `set-triggers:${previousMode}->${args.mode}`,
      verb: "patch",
      beforeObject: before,
      predictedObject: predicted,
      rollbackArgs: rollback,
      apply: (dryRun) => args.writer.patch(apiVersion, kind, args.name, args.namespace, patch, dryRun),
      summary: {
        mode: args.mode,
        pausedBefore: beforePaused,
        pausedAfter: afterPaused,
        resumeIfPaused: args.resumeIfPaused,
      },
    };
  })();
}

function setPausedPlan(args: {
  config: OpenShiftWriteConfig;
  writer: OpenShiftWriter;
  namespace: string;
  kind: "Deployment" | "DeploymentConfig";
  name: string;
  paused: boolean;
}): Promise<WritePlan> {
  return (async () => {
    ensureNamespace(args.config, args.namespace);
    const { apiVersion, kind } = workloadVersion(args.kind);
    ensureKind(args.config, apiVersion, kind);
    await requireAccess(args.writer, { apiVersion, kind, namespace: args.namespace, name: args.name, verb: "get" });
    await requireAccess(args.writer, { apiVersion, kind, namespace: args.namespace, name: args.name, verb: "patch" });
    const before = await args.writer.get(apiVersion, kind, args.name, args.namespace);
    const predicted = clone(before);
    const wasPaused = record(predicted["spec"])["paused"] === true;
    record(predicted["spec"])["paused"] = args.paused;
    return {
      target: target(apiVersion, kind, args.namespace, args.name),
      operation: args.paused ? "rollout-pause" : "rollout-resume",
      verb: "patch",
      beforeObject: before,
      predictedObject: predicted,
      rollbackArgs: wasPaused === args.paused ? [] : [{
        name: args.paused ? "openshift_rollout_resume" : "openshift_rollout_pause",
        arguments: { namespace: args.namespace, kind: args.kind, name: args.name, dryRun: true },
      }],
      apply: (dryRun) => args.writer.patch(
        apiVersion,
        kind,
        args.name,
        args.namespace,
        workloadPatch(before, { spec: { paused: args.paused } }),
        dryRun,
      ),
      summary: { paused: args.paused },
    };
  })();
}

function restartPlan(args: {
  config: OpenShiftWriteConfig;
  writer: OpenShiftWriter;
  namespace: string;
  kind: "Deployment" | "DeploymentConfig";
  name: string;
}): Promise<WritePlan> {
  return (async () => {
    ensureNamespace(args.config, args.namespace);
    const { apiVersion, kind } = workloadVersion(args.kind);
    ensureKind(args.config, apiVersion, kind);
    await requireAccess(args.writer, { apiVersion, kind, namespace: args.namespace, name: args.name, verb: "get" });
    await requireAccess(args.writer, {
      apiVersion,
      kind,
      namespace: args.namespace,
      name: args.name,
      verb: kind === "DeploymentConfig" ? "create" : "patch",
      subresource: kind === "DeploymentConfig" ? "instantiate" : undefined,
    });
    const before = await args.writer.get(apiVersion, kind, args.name, args.namespace);
    if (kind === "DeploymentConfig") {
      const latest = Number(record(before["status"])["latestVersion"] ?? 0);
      return {
        target: target(apiVersion, kind, args.namespace, args.name),
        operation: "rollout-restart-native-deploymentconfig",
        verb: "create",
        subresource: "instantiate",
        beforeObject: before,
        predictedObject: clone(before),
        beforeState: { kind, name: args.name, latestVersion: latest },
        afterState: { kind, name: args.name, latestVersion: latest + 1, action: "instantiate latest" },
        forceChange: true,
        rollbackArgs: [],
        apply: (dryRun) => args.writer.createSubresource(
          apiVersion,
          kind,
          args.name,
          args.namespace,
          "instantiate",
          {
            apiVersion,
            kind: "DeploymentRequest",
            name: args.name,
            latest: true,
            force: true,
          },
          dryRun,
        ),
        readAfter: () => args.writer.get(apiVersion, kind, args.name, args.namespace),
        summary: {
          rollback: "No spec rollback is required; restart creates a new rollout from the same deployment spec.",
        },
      };
    }
    const predicted = clone(before);
    const template = record(record(predicted["spec"])["template"]);
    const metadata = record(template["metadata"]);
    const annotations = record(metadata["annotations"]);
    annotations["kubectl.kubernetes.io/restartedAt"] =
      `raven-restart-${String(before.metadata?.resourceVersion ?? "unknown")}`;
    metadata["annotations"] = annotations;
    return {
      target: target(apiVersion, kind, args.namespace, args.name),
      operation: "rollout-restart",
      verb: "patch",
      beforeObject: before,
      predictedObject: predicted,
      forceChange: true,
      rollbackArgs: [],
      apply: (dryRun) => args.writer.patch(
        apiVersion,
        kind,
        args.name,
        args.namespace,
        workloadPatch(before, { spec: { template: { metadata } } }),
        dryRun,
      ),
      summary: {
        rollback: "No spec rollback is required; restart uses the same container images and workload spec.",
      },
    };
  })();
}

function workloadImageForRevision(
  object: KubeObject,
  container: string,
): string {
  const found = containers(object).find((item) => item["name"] === container);
  if (!found || typeof found["image"] !== "string") {
    throw new Error(`Container '${container}' does not exist in revision object ${object.metadata?.name ?? "(unknown)"}.`);
  }
  return imageAtDigest(found["image"], found["image"]);
}

async function rollbackDigestFromRevision(
  writer: OpenShiftWriter,
  namespace: string,
  kind: "Deployment" | "DeploymentConfig",
  name: string,
  container: string,
  revision: number,
): Promise<string> {
  const apiVersion = kind === "Deployment" ? "apps/v1" : "v1";
  const revisionKind = kind === "Deployment" ? "ReplicaSet" : "ReplicationController";
  await requireAccess(writer, { apiVersion, kind: revisionKind, namespace, verb: "list" });
  const items = await listAll(writer, apiVersion, revisionKind, namespace);
  const candidate = items.find((item) => {
    const annotations = record(item.metadata?.annotations);
    if (kind === "Deployment") {
      return item.metadata?.ownerReferences?.some((owner) => owner.kind === "Deployment" && owner.name === name) &&
        Number(annotations["deployment.kubernetes.io/revision"]) === revision;
    }
    return annotations["openshift.io/deployment-config.name"] === name &&
      Number(annotations["openshift.io/deployment-config.latest-version"]) === revision;
  });
  if (!candidate) throw new Error(`Revision ${revision} was not found for ${kind}/${name}.`);
  return workloadImageForRevision(candidate, container);
}

function undoPlan(args: {
  config: OpenShiftWriteConfig;
  writer: OpenShiftWriter;
  namespace: string;
  kind: "Deployment" | "DeploymentConfig";
  name: string;
  container: string;
  revision?: number;
  digest?: string;
}): Promise<WritePlan> {
  return (async () => {
    ensureNamespace(args.config, args.namespace);
    if ((args.revision === undefined) === (args.digest === undefined)) {
      throw new Error("Specify exactly one of revision or digest for rollback; implicit previous revision is not supported.");
    }
    const { apiVersion, kind } = workloadVersion(args.kind);
    ensureKind(args.config, apiVersion, kind);
    await requireAccess(args.writer, { apiVersion, kind, namespace: args.namespace, name: args.name, verb: "get" });
    await requireAccess(args.writer, { apiVersion, kind, namespace: args.namespace, name: args.name, verb: "patch" });
    const before = await args.writer.get(apiVersion, kind, args.name, args.namespace);
    const current = containers(before).find((item) => item["name"] === args.container)?.["image"];
    if (typeof current !== "string") throw new Error(`Container '${args.container}' does not exist.`);
    const desired = args.digest !== undefined
      ? imageAtDigest(current, args.digest)
      : await rollbackDigestFromRevision(args.writer, args.namespace, args.kind, args.name, args.container, args.revision!);
    const predicted = updateContainerImage(before, args.container, desired);
    return {
      target: target(apiVersion, kind, args.namespace, args.name),
      operation: `rollout-undo:${args.revision ?? parseImageDigest(args.digest!)}`,
      verb: "patch",
      beforeObject: before,
      predictedObject: predicted,
      rollbackArgs: rollbackImageArgs(target(apiVersion, kind, args.namespace, args.name), args.container, current),
      apply: (dryRun) => args.writer.patch(
        apiVersion,
        kind,
        args.name,
        args.namespace,
        workloadPatch(before, {
          spec: { template: { spec: { containers: containers(predicted) } } },
        }),
        dryRun,
      ),
      summary: {
        requested: args.revision === undefined ? { digest: parseImageDigest(args.digest!) } : { revision: args.revision },
        resolvedDigest: parseImageDigest(desired),
      },
    };
  })();
}

async function hpaTargets(
  config: OpenShiftWriteConfig,
  writer: OpenShiftWriter,
  namespace: string,
  kind: WorkloadKind,
  name: string,
): Promise<string[]> {
  if (config.deniedKinds.has("horizontalpodautoscaler")) {
    throw new Error(
      "HorizontalPodAutoscaler is denied, so scale cannot verify that a controller will not override the replica count.",
    );
  }
  await requireAccess(writer, {
    apiVersion: "autoscaling/v2",
    kind: "HorizontalPodAutoscaler",
    namespace,
    verb: "list",
  });
  const items = await listAll(writer, "autoscaling/v2", "HorizontalPodAutoscaler", namespace);
  return items.flatMap((item) => {
    const ref = record(record(item["spec"])["scaleTargetRef"]);
    return ref["name"] === name && ref["kind"] === kind ? [String(item.metadata?.name ?? "(unknown)")] : [];
  });
}

function scalePlan(args: {
  config: OpenShiftWriteConfig;
  writer: OpenShiftWriter;
  namespace: string;
  kind: WorkloadKind;
  name: string;
  replicas: number;
  force: boolean;
}): Promise<WritePlan> {
  return (async () => {
    ensureNamespace(args.config, args.namespace);
    const { apiVersion, kind } = workloadVersion(args.kind);
    ensureKind(args.config, apiVersion, kind);
    if (args.config.maxReplicas !== undefined && args.replicas > args.config.maxReplicas) {
      throw new Error(`Requested replicas ${args.replicas} exceeds OPENSHIFT_MAX_REPLICAS=${args.config.maxReplicas}.`);
    }
    if (args.replicas === 0 && !args.force) {
      throw new Error("Scaling to zero is destructive; pass force=true only after explicit approval.");
    }
    await requireAccess(args.writer, { apiVersion, kind, namespace: args.namespace, name: args.name, verb: "get" });
    await requireAccess(args.writer, { apiVersion, kind, namespace: args.namespace, name: args.name, verb: "patch" });
    const hpas = await hpaTargets(args.config, args.writer, args.namespace, kind, args.name);
    if (hpas.length && !args.force) {
      throw new Error(
        `HorizontalPodAutoscaler target(s) ${hpas.join(", ")} will override a manual replica count. ` +
          "Pass force=true only after explicit approval.",
      );
    }
    const before = await args.writer.get(apiVersion, kind, args.name, args.namespace);
    const predicted = clone(before);
    record(predicted["spec"])["replicas"] = args.replicas;
    const previous = Number(record(before["spec"])["replicas"] ?? 0);
    return {
      target: target(apiVersion, kind, args.namespace, args.name),
      operation: `scale:${previous}->${args.replicas}`,
      verb: "patch",
      beforeObject: before,
      predictedObject: predicted,
      rollbackArgs: [{
        name: "openshift_scale",
        arguments: {
          namespace: args.namespace,
          kind,
          name: args.name,
          replicas: previous,
          force: previous === 0,
          dryRun: true,
        },
      }],
      apply: (dryRun) => args.writer.patch(
        apiVersion,
        kind,
        args.name,
        args.namespace,
        workloadPatch(before, { spec: { replicas: args.replicas } }),
        dryRun,
      ),
      summary: {
        hpaTargets: hpas,
        destructive: args.replicas === 0,
      },
    };
  })();
}

function workloadStatus(object: KubeObject) {
  const spec = record(object["spec"]);
  const status = record(object["status"]);
  const metadata = record(object.metadata);
  const desired = Number(spec["replicas"] ?? 1);
  return {
    desired,
    replicas: Number(status["replicas"] ?? status["readyReplicas"] ?? 0),
    updated: Number(status["updatedReplicas"] ?? status["readyReplicas"] ?? 0),
    ready: Number(status["readyReplicas"] ?? 0),
    available: Number(status["availableReplicas"] ?? status["readyReplicas"] ?? 0),
    paused: spec["paused"] === true,
    observedGeneration: status["observedGeneration"],
    generation: metadata["generation"],
  };
}

function summarizeEvents(items: KubeObject[]) {
  return items.map((event) => ({
    type: event["type"],
    reason: event["reason"],
    message: event["message"],
    lastTimestamp: event["lastTimestamp"] ?? event["eventTime"],
  }));
}

async function recentEvents(
  reader: OpenShiftReader,
  namespace: string,
  name: string,
): Promise<ReturnType<typeof summarizeEvents>> {
  const page = await reader.list("v1", "Event", {
    namespace,
    fieldSelector: `involvedObject.name=${name}`,
    limit: 20,
  });
  return summarizeEvents(page.items);
}

function digestFromImage(image: string | undefined): string | undefined {
  if (!image) return undefined;
  try {
    return parseImageDigest(image);
  } catch {
    return undefined;
  }
}

async function rolloutImages(
  reader: OpenShiftReader,
  namespace: string,
  kind: "Deployment" | "DeploymentConfig",
  name: string,
  object: KubeObject,
): Promise<{ revision: number | undefined; containers: { name: string; image?: string; digest?: string }[] }> {
  let revision: number | undefined;
  let controllerKind: "ReplicaSet" | "ReplicationController";
  let controllerName: string | undefined;
  let controller: KubeObject | undefined;

  if (kind === "Deployment") {
    controllerKind = "ReplicaSet";
    const items = await listAll(reader, "apps/v1", "ReplicaSet", namespace);
    const owned = items.filter((item) =>
      item.metadata?.ownerReferences?.some((owner) => owner.kind === "Deployment" && owner.name === name),
    );
    controller = owned.sort((a, b) => {
      const left = Number(record(a.metadata?.annotations)["deployment.kubernetes.io/revision"] ?? 0);
      const right = Number(record(b.metadata?.annotations)["deployment.kubernetes.io/revision"] ?? 0);
      return right - left;
    })[0];
    revision = Number(
      record(controller?.metadata?.annotations)["deployment.kubernetes.io/revision"] ?? undefined,
    ) || undefined;
    controllerName = controller?.metadata?.name;
  } else {
    controllerKind = "ReplicationController";
    revision = Number(record(object["status"])["latestVersion"] ?? undefined) || undefined;
    if (revision !== undefined) {
      controllerName = `${name}-${revision}`;
      const items = await listAll(reader, "v1", "ReplicationController", namespace);
      controller = items.find((item) =>
        item.metadata?.name === controllerName &&
        record(item.metadata?.annotations)["openshift.io/deployment-config.name"] === name,
      );
    }
  }

  const specContainers = containers(controller ?? object);
  const pods = await listAll(reader, "v1", "Pod", namespace);
  const pod = pods.find((item) =>
    item.metadata?.ownerReferences?.some(
      (owner) => owner.kind === controllerKind && owner.name === controllerName,
    ),
  );
  const statuses = record(pod?.["status"])["containerStatuses"] as unknown[] | undefined;
  return {
    revision,
    containers: specContainers.map((container) => {
      const containerName = String(container["name"] ?? "");
      const containerStatus = (statuses ?? [])
        .map(record)
        .find((item) => item["name"] === containerName);
      const image = typeof container["image"] === "string" ? container["image"] : undefined;
      const imageID = typeof containerStatus?.["imageID"] === "string"
        ? containerStatus["imageID"] as string
        : undefined;
      return {
        name: containerName,
        image,
        digest: digestFromImage(imageID) ?? digestFromImage(image),
      };
    }),
  };
}

async function rolloutStatus(
  reader: OpenShiftReader,
  args: {
    namespace: string;
    kind: "Deployment" | "DeploymentConfig";
    name: string;
    timeoutSeconds: number;
  },
): Promise<unknown> {
  const kind = args.kind;
  const { apiVersion } = workloadVersion(kind);
  const deadline = Date.now() + args.timeoutSeconds * 1_000;
  let object: KubeObject;
  let status: ReturnType<typeof workloadStatus>;
  let current:
    | Awaited<ReturnType<typeof rolloutImages>>
    | undefined;
  do {
    object = await reader.get(apiVersion, kind, args.name, args.namespace);
    status = workloadStatus(object);
    const observed = Number(status.observedGeneration ?? 0);
    const generation = Number(status.generation ?? 0);
    const progressing = (
      record(object["status"])["conditions"] as unknown[] | undefined
    )?.map(record).find((condition) =>
      condition["type"] === "Progressing" && condition["reason"] === "ProgressDeadlineExceeded",
    );
    current = await rolloutImages(reader, args.namespace, kind, args.name, object);
    if (progressing && observed >= generation) {
      return {
        target: target(apiVersion, kind, args.namespace, args.name),
        complete: false,
        reason: "ProgressDeadlineExceeded",
        message: typeof progressing["message"] === "string"
          ? progressing["message"]
          : "Deployment exceeded its progress deadline.",
        ...status,
        revision: current.revision,
        containers: current.containers,
        recentEvents: await recentEvents(reader, args.namespace, args.name),
      };
    }
    const complete = status.paused === false &&
      observed >= generation &&
      status.replicas <= status.updated &&
      status.updated >= status.desired &&
      status.ready >= status.desired &&
      status.available >= status.desired;
    if (complete) break;
    if (Date.now() >= deadline) {
      return {
        target: target(apiVersion, kind, args.namespace, args.name),
        complete: false,
        reason: `timeout after ${args.timeoutSeconds}s`,
        ...status,
        revision: current.revision,
        containers: current.containers,
        recentEvents: await recentEvents(reader, args.namespace, args.name),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  } while (true);
  const events = await recentEvents(reader, args.namespace, args.name);
  return {
    target: target(apiVersion, kind, args.namespace, args.name),
    complete: true,
    ...status,
    revision: current?.revision,
    containers: current?.containers ?? [],
    recentEvents: events,
  };
}

export function registerWriteTools(options: RegisterWriteToolsOptions): void {
  const { server, config, guard, reader, run } = options;
  server.tool(
    "openshift_rollout_status",
    "Wait for a Deployment or DeploymentConfig rollout to become ready within a bounded timeout.",
    {
      namespace: namespaceSchema,
      kind: workloadKindSchema,
      name: resourceNameSchema,
      timeoutSeconds: z.number().int().min(1).max(3_600).default(300),
    },
    READ_ONLY,
    (args) => run(async () => {
      const allowed = options.config.allowedNamespaces;
      if (!allowed.includes(args.namespace)) {
        throw new Error(`Namespace '${args.namespace}' is not in OPENSHIFT_ALLOWED_NAMESPACES.`);
      }
      return rolloutStatus(reader(), args);
    }),
  );

  if (!config.toolsets.has("rollout")) return registerScaleTool(options);

  server.tool(
    "openshift_set_image",
    "Set one workload container to an immutable digest; live use requires a matching dry-run token.",
    {
      namespace: namespaceSchema,
      kind: workloadKindSchema,
      name: resourceNameSchema,
      container: resourceNameSchema,
      image: digestSchema,
      dryRun: dryRunSchema,
      confirm: confirmSchema,
    },
    WRITE_ANNOTATIONS,
    (args) => run(() => guard().execute(
      "openshift_set_image",
      "rollout",
      args,
      (client) => setImagePlan({ ...args, config, writer: client }),
    )),
  );

  server.tool(
    "openshift_tag_image",
    "Point an existing ImageStream tag at a verified digest; automatic rollouts are refused unless explicitly overridden.",
    {
      sourceNamespace: namespaceSchema,
      sourceImageStream: resourceNameSchema,
      sourceDigest: digestSchema,
      targetNamespace: namespaceSchema,
      targetImageStream: resourceNameSchema,
      targetTag: resourceNameSchema,
      allowTriggeredRollout: z.boolean().default(false),
      dryRun: dryRunSchema,
      confirm: confirmSchema,
    },
    WRITE_ANNOTATIONS,
    (args) => run(() => guard().execute(
      "openshift_tag_image",
      "rollout",
      args,
      (client) => tagImagePlan({ ...args, config, writer: client }),
    )),
  );

  server.tool(
    "openshift_set_triggers",
    "Switch workload image triggers to manual or automatic, reporting pause state.",
    {
      namespace: namespaceSchema,
      kind: workloadKindSchema,
      name: resourceNameSchema,
      mode: z.enum(["manual", "automatic"]),
      resumeIfPaused: z.boolean().default(true),
      dryRun: dryRunSchema,
      confirm: confirmSchema,
    },
    WRITE_ANNOTATIONS,
    (args) => run(() => guard().execute(
      "openshift_set_triggers",
      "rollout",
      args,
      (client) => setTriggersPlan({ ...args, config, writer: client }),
    )),
  );

  for (const [name, paused] of [
    ["openshift_rollout_pause", true],
    ["openshift_rollout_resume", false],
  ] as const) {
    server.tool(
      name,
      paused ? "Pause rollout processing for one workload." : "Resume rollout processing for one paused workload.",
      {
        namespace: namespaceSchema,
        kind: workloadKindSchema,
        name: resourceNameSchema,
        dryRun: dryRunSchema,
        confirm: confirmSchema,
      },
      WRITE_ANNOTATIONS,
      (args) => run(() => guard().execute(
        name,
        "rollout",
        args,
        (client) => setPausedPlan({ ...args, config, writer: client, paused }),
      )),
    );
  }

  server.tool(
    "openshift_rollout_restart",
    "Restart a workload; DeploymentConfig uses the native instantiate API.",
    {
      namespace: namespaceSchema,
      kind: workloadKindSchema,
      name: resourceNameSchema,
      dryRun: dryRunSchema,
      confirm: confirmSchema,
    },
    NON_IDEMPOTENT_WRITE_ANNOTATIONS,
    (args) => run(() => guard().execute(
      "openshift_rollout_restart",
      "rollout",
      args,
      (client) => restartPlan({ ...args, config, writer: client }),
    )),
  );

  server.tool(
    "openshift_rollout_undo",
    "Roll back one container to an explicit digest or resolved prior revision; implicit previous is refused.",
    {
      namespace: namespaceSchema,
      kind: workloadKindSchema,
      name: resourceNameSchema,
      container: resourceNameSchema,
      revision: z.number().int().min(1).optional(),
      digest: digestSchema.optional(),
      dryRun: dryRunSchema,
      confirm: confirmSchema,
    },
    WRITE_ANNOTATIONS,
    (args) => run(() => guard().execute(
      "openshift_rollout_undo",
      "rollout",
      args,
      (client) => undoPlan({ ...args, config, writer: client }),
    )),
  );

  registerScaleTool(options);
}

function registerScaleTool(options: RegisterWriteToolsOptions): void {
  const { server, config, guard, run } = options;
  if (!config.toolsets.has("scale")) return;
  server.tool(
    "openshift_scale",
    "Set workload replicas; HPA targets and scaling to zero require force.",
    {
      namespace: namespaceSchema,
      kind: z.enum(["Deployment", "DeploymentConfig", "StatefulSet"]),
      name: resourceNameSchema,
      replicas: z.number().int().min(0),
      force: z.boolean().default(false),
      dryRun: dryRunSchema,
      confirm: confirmSchema,
    },
    DESTRUCTIVE_WRITE_ANNOTATIONS,
    (args) => run(() => guard().execute(
      "openshift_scale",
      "scale",
      args,
      (client) => scalePlan({ ...args, config, writer: client }),
    )),
  );
}
