import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ApiException } from "@kubernetes/client-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadOpenShiftWriteConfig, type OpenShiftWriteConfig } from "../config.js";
import type {
  KubeObject,
  OpenShiftAccessReview,
  OpenShiftActor,
  OpenShiftWriter,
} from "../openshift-client.js";
import { createOpenShiftServer } from "../server.js";
import type { OpenShiftWriteAuditRecord, OpenShiftWriteAuditSink } from "../write-audit.js";

const OLD_DIGEST = `sha256:${"1".repeat(64)}`;
const NEW_DIGEST = `sha256:${"2".repeat(64)}`;

function workload(
  kind: "Deployment" | "DeploymentConfig" | "StatefulSet" = "Deployment",
  name = "api",
): KubeObject {
  return {
    apiVersion: kind === "DeploymentConfig" ? "apps.openshift.io/v1" : "apps/v1",
    kind,
    metadata: {
      name,
      namespace: "app-dev",
      resourceVersion: "10",
      generation: 3,
      annotations: {},
    },
    spec: {
      replicas: 2,
      paused: false,
      template: {
        metadata: { annotations: {} },
        spec: {
          containers: [{
            name: "app",
            image: `registry.example/api@${OLD_DIGEST}`,
            env: [{ name: "DB_PASSWORD", value: "not-for-audit" }],
          }],
        },
      },
      ...(kind === "DeploymentConfig"
        ? {
            triggers: [{
              type: "ImageChange",
              imageChangeParams: {
                automatic: true,
                from: { kind: "ImageStreamTag", name: "api:latest" },
                containerNames: ["app"],
              },
            }],
          }
        : {}),
    },
    status: {
      observedGeneration: 3,
      updatedReplicas: 2,
      readyReplicas: 2,
      availableReplicas: 2,
      latestVersion: 4,
    },
  };
}

function mergePatch(before: KubeObject, patch: Record<string, unknown>): KubeObject {
  const out = structuredClone(before);
  if (patch["metadata"]) {
    out.metadata = { ...out.metadata, ...(patch["metadata"] as object) } as KubeObject["metadata"];
  }
  if (patch["spec"]) {
    const specPatch = record(patch["spec"]);
    const spec = record(out["spec"]);
    if ("paused" in specPatch) spec["paused"] = specPatch["paused"];
    if ("replicas" in specPatch) spec["replicas"] = specPatch["replicas"];
    if ("triggers" in specPatch) spec["triggers"] = specPatch["triggers"];
    const template = record(specPatch["template"]);
    if (Object.keys(template).length) {
      const outTemplate = record(spec["template"]);
      if (template["metadata"]) outTemplate["metadata"] = template["metadata"];
      const podSpec = record(template["spec"]);
      if (podSpec["containers"]) record(outTemplate["spec"])["containers"] = podSpec["containers"];
    }
  }
  if (patch["tag"]) out["tag"] = patch["tag"];
  return out;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function config(extra: Record<string, string> = {}): OpenShiftWriteConfig {
  return loadOpenShiftWriteConfig({
    OPENSHIFT_ALLOWED_NAMESPACES: "app-dev,app-test",
    OPENSHIFT_WRITE_ENABLED: "true",
    OPENSHIFT_WRITE_TOOLSETS: "rollout,scale",
    OPENSHIFT_ALLOWED_CLUSTER_HOSTS: "api.example.test",
    OPENSHIFT_MAX_REPLICAS: "10",
    ...extra,
  });
}

function mockWriter(initial: KubeObject = workload()) {
  const writer = {
    clusterContext: vi.fn(() => ({
      context: "app-dev",
      host: "https://api.example.test:6443",
      kubeconfigUser: "kube-user",
    })),
    actor: vi.fn<() => Promise<OpenShiftActor>>().mockResolvedValue({ username: "verified-user", groups: ["dev"] }),
    access: vi.fn().mockResolvedValue({
      allowed: true,
      verb: "patch",
      resource: "deployments",
    } satisfies OpenShiftAccessReview),
    list: vi.fn().mockResolvedValue({ items: [] }),
    get: vi.fn().mockResolvedValue(initial),
    podLog: vi.fn(),
    isNamespaced: vi.fn().mockResolvedValue(true),
    patch: vi.fn(async (_v: string, _k: string, _n: string, _ns: string, patch: Record<string, unknown>) =>
      mergePatch(initial, patch)),
    create: vi.fn().mockImplementation(async (object: KubeObject) => object),
    createSubresource: vi.fn().mockResolvedValue({
      apiVersion: "apps.openshift.io/v1",
      kind: "DeploymentConfig",
      metadata: { name: "api", namespace: "app-dev", resourceVersion: "11" },
    }),
  } satisfies OpenShiftWriter;
  return writer;
}

function mockAudit(): OpenShiftWriteAuditSink & { append: ReturnType<typeof vi.fn> } {
  return { append: vi.fn().mockResolvedValue({}) };
}

async function connect(
  writer: ReturnType<typeof mockWriter>,
  audit = mockAudit(),
  writeConfig = config(),
  now = Date.now,
) {
  const server = createOpenShiftServer({ writer, writeConfig, writeAudit: audit, now });
  const client = new Client({ name: "write-test", version: "0.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: () => Promise.all([client.close(), server.close()]),
  };
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const [first] = result.content as { type: string; text: string }[];
  if (first?.type !== "text") throw new Error("Expected text");
  return first.text;
}

describe("OpenShift write configuration", () => {
  it("defaults writes off and refuses unknown list settings", () => {
    const disabled = loadOpenShiftWriteConfig({ OPENSHIFT_ALLOWED_NAMESPACES: "app-dev" });
    expect(disabled.enabled).toBe(false);
    expect(disabled.toolsets.size).toBe(0);
    expect(disabled.deniedKinds).toEqual(expect.objectContaining(new Set(["secret", "namespace"])));
    expect(() => config({ OPENSHIFT_WRITE_TOOLSETS: "rollout,typo" })).toThrow(/unknown toolset.*typo/i);
    expect(() => config({ OPENSHIFT_CONFIRM_TTL_SECONDS: "301" })).toThrow(/between 1 and 300/);
    expect(() => config({ OPENSHIFT_ALLOWED_CLUSTER_HOSTS: "*.example.test" })).toThrow(/exact HTTPS host names/);
  });
});

describe("OpenShift Phase 1 writes", () => {
  const closes: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    await Promise.all(closes.splice(0).map((close) => close()));
    vi.restoreAllMocks();
  });

  it("refuses writes on an upgraded server with no write opt-in", async () => {
    const writer = mockWriter();
    const disabled = config({ OPENSHIFT_WRITE_ENABLED: "false" });
    const { client, close } = await connect(writer, mockAudit(), disabled);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${NEW_DIGEST}`,
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/writes are disabled/i);
    expect(writer.patch).not.toHaveBeenCalled();
  });

  it("does not register toolsets that are not listed", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer, mockAudit(), config({ OPENSHIFT_WRITE_TOOLSETS: "scale" }));
    closes.push(close);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain("openshift_scale");
    expect(names).not.toContain("openshift_set_image");
    expect(names).toContain("openshift_rollout_status");
    const scale = (await client.listTools()).tools.find((tool) => tool.name === "openshift_scale");
    expect(scale?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  });

  it("rejects a namespace before reading the workload", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "other",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${NEW_DIGEST}`,
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/not in OPENSHIFT_ALLOWED_NAMESPACES/);
    expect(writer.get).not.toHaveBeenCalled();
  });

  it("refuses a cluster host outside the exact allow-list before reading", async () => {
    const writer = mockWriter();
    writer.clusterContext.mockReturnValue({
      context: "wrong-cluster",
      host: "https://api.other.example.test:6443",
      kubeconfigUser: "kube-user",
    });
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${NEW_DIGEST}`,
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/not in OPENSHIFT_ALLOWED_CLUSTER_HOSTS/);
    expect(writer.get).not.toHaveBeenCalled();
  });

  it("honors fixed and additive denied kinds", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(
      writer,
      mockAudit(),
      config({ OPENSHIFT_DENIED_KINDS: "Deployment" }),
    );
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${NEW_DIGEST}`,
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/denied by the OpenShift write policy/);
    expect(writer.get).not.toHaveBeenCalled();
  });

  it("refuses a digest from a different repository than the container's current one", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `attacker.example/api@${NEW_DIGEST}`,
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/does not match the container's current repository/);
    expect(writer.patch).not.toHaveBeenCalled();
  });

  it("refuses a cluster-scoped target from discovery", async () => {
    const writer = mockWriter();
    writer.isNamespaced.mockResolvedValue(false);
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${NEW_DIGEST}`,
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/cluster-scoped; OpenShift writes are namespaced only/);
    expect(writer.patch).not.toHaveBeenCalled();
  });

  it("defaults to dry-run, returns a confirmation, and refuses a live call without it", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer);
    closes.push(close);
    const args = {
      namespace: "app-dev",
      kind: "Deployment",
      name: "api",
      container: "app",
      image: `registry.example/api@${NEW_DIGEST}`,
    };
    const dry = JSON.parse(text(await client.callTool({ name: "openshift_set_image", arguments: args })));
    expect(dry.dryRun).toBe(true);
    expect(dry.confirmation).toMatch(/^raven-confirm-/);
    expect(writer.patch).toHaveBeenCalledWith(
      "apps/v1",
      "Deployment",
      "api",
      "app-dev",
      expect.anything(),
      true,
    );
    const live = await client.callTool({
      name: "openshift_set_image",
      arguments: { ...args, dryRun: false },
    });
    expect(live.isError).toBe(true);
    expect(text(live)).toMatch(/current confirm token/i);
    expect(writer.patch).toHaveBeenCalledTimes(1);
  });

  it("rejects mutable images and never writes", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: "registry.example/api:latest",
      },
    });
    expect(result.isError).toBe(true);
    expect(writer.patch).not.toHaveBeenCalled();
  });

  it("binds confirmation to actor, expires it, and consumes it once", async () => {
    let now = Date.UTC(2026, 0, 1);
    let username = "verified-user";
    const writer = mockWriter();
    writer.actor.mockImplementation(async () => ({ username }));
    const { client, close } = await connect(writer, mockAudit(), config(), () => now);
    closes.push(close);
    const args = {
      namespace: "app-dev",
      kind: "Deployment",
      name: "api",
      container: "app",
      image: `registry.example/api@${NEW_DIGEST}`,
    };
    const dry = JSON.parse(text(await client.callTool({ name: "openshift_set_image", arguments: args })));
    username = "different-user";
    const wrongActor = await client.callTool({
      name: "openshift_set_image",
      arguments: { ...args, dryRun: false, confirm: dry.confirmation },
    });
    expect(wrongActor.isError).toBe(true);
    expect(text(wrongActor)).toMatch(/different verified actor/i);

    username = "verified-user";
    const secondDry = JSON.parse(text(await client.callTool({ name: "openshift_set_image", arguments: args })));
    now += 300_001;
    const expired = await client.callTool({
      name: "openshift_set_image",
      arguments: { ...args, dryRun: false, confirm: secondDry.confirmation },
    });
    expect(expired.isError).toBe(true);
    expect(text(expired)).toMatch(/expired/i);
  });

  it("refuses a live write when the active cluster host changes after dry-run", async () => {
    const writer = mockWriter();
    writer.clusterContext
      .mockReturnValueOnce({ context: "app-dev", host: "https://api.example.test:6443", kubeconfigUser: "kube-user" })
      .mockReturnValueOnce({ context: "app-dev", host: "https://api.example.test:6443", kubeconfigUser: "kube-user" })
      .mockReturnValueOnce({ context: "app-dev", host: "https://api.changed.test:6443", kubeconfigUser: "kube-user" });
    const { client, close } = await connect(writer);
    closes.push(close);
    const args = {
      namespace: "app-dev",
      kind: "Deployment",
      name: "api",
      container: "app",
      image: `registry.example/api@${NEW_DIGEST}`,
    };
    const dry = JSON.parse(text(await client.callTool({ name: "openshift_set_image", arguments: args })));
    const live = await client.callTool({
      name: "openshift_set_image",
      arguments: { ...args, dryRun: false, confirm: dry.confirmation },
    });
    expect(live.isError).toBe(true);
    expect(text(live)).toMatch(/not in OPENSHIFT_ALLOWED_CLUSTER_HOSTS|changed after the dry run/);
    expect(writer.patch).toHaveBeenCalledTimes(1);
  });

  it("consumes a valid confirmation token once", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer);
    closes.push(close);
    const args = {
      namespace: "app-dev",
      kind: "Deployment",
      name: "api",
      container: "app",
      image: `registry.example/api@${NEW_DIGEST}`,
    };
    const dry = JSON.parse(text(await client.callTool({ name: "openshift_set_image", arguments: args })));
    const live = await client.callTool({
      name: "openshift_set_image",
      arguments: { ...args, dryRun: false, confirm: dry.confirmation },
    });
    expect(live.isError).toBeFalsy();
    const replay = await client.callTool({
      name: "openshift_set_image",
      arguments: { ...args, dryRun: false, confirm: dry.confirmation },
    });
    expect(replay.isError).toBe(true);
    expect(text(replay)).toMatch(/current confirm token/i);
    expect(writer.patch).toHaveBeenCalledTimes(2);
  });

  it("treats identical image state as a no-op", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${OLD_DIGEST}`,
      },
    })));
    expect(result).toMatchObject({ noOp: true, changed: false });
    expect(writer.patch).not.toHaveBeenCalled();
  });

  it("rejects an invalid confirm token on a live no-op instead of reporting success", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${OLD_DIGEST}`,
        dryRun: false,
        confirm: "raven-confirm-already-used",
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/current confirm token/i);
    expect(writer.patch).not.toHaveBeenCalled();
  });

  it("returns digest-based rollback args and resolves revision undo to a digest", async () => {
    const writer = mockWriter();
    const replica = workload("Deployment", "api-7");
    record(replica.metadata?.annotations)["deployment.kubernetes.io/revision"] = "7";
    record(replica["metadata"])["ownerReferences"] = [{ kind: "Deployment", name: "api" }];
    record(record(record(replica["spec"])["template"])["spec"])["containers"] = [{
      name: "app",
      image: `registry.example/api@${NEW_DIGEST}`,
    }];
    writer.list.mockResolvedValueOnce({ items: [replica] });
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_rollout_undo",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        revision: 7,
      },
    })));
    expect(result.summary.resolvedDigest).toBe(NEW_DIGEST);
    expect(result.rollbackArgs[0]).toMatchObject({
      name: "openshift_set_image",
      arguments: { image: `registry.example/api@${OLD_DIGEST}` },
    });
    const replay = JSON.parse(text(await client.callTool({
      name: result.rollbackArgs[0].name,
      arguments: result.rollbackArgs[0].arguments,
    })));
    expect(replay.noOp).toBe(true);
  });

  it("resumes a workload after switching triggers to manual and always reports pause state", async () => {
    const dc = workload("DeploymentConfig");
    record(dc["spec"])["paused"] = true;
    const writer = mockWriter(dc);
    writer.get.mockResolvedValue(dc);
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_set_triggers",
      arguments: {
        namespace: "app-dev",
        kind: "DeploymentConfig",
        name: "api",
        mode: "manual",
        resumeIfPaused: true,
      },
    })));
    expect(result.summary).toMatchObject({ mode: "manual", pausedBefore: true, pausedAfter: false });
    const patch = writer.patch.mock.calls[0]?.[4] as Record<string, unknown>;
    expect(record(patch["spec"])["paused"]).toBe(false);
  });

  it("returns no-op when every Deployment trigger is already paused for manual mode", async () => {
    const deployment = workload("Deployment");
    record(deployment["spec"])["paused"] = true;
    record(deployment.metadata?.annotations)["image.openshift.io/triggers"] = JSON.stringify([
      {
        from: { kind: "ImageStreamTag", name: "api:latest" },
        fieldPath: "spec.template.spec.containers[?(@.name==\"app\")].image",
        paused: true,
      },
      {
        from: { kind: "ImageStreamTag", name: "sidecar:latest" },
        fieldPath: "spec.template.spec.containers[?(@.name==\"sidecar\")].image",
        paused: true,
      },
    ]);
    const writer = mockWriter(deployment);
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_set_triggers",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        mode: "manual",
        resumeIfPaused: true,
      },
    })));
    expect(result).toMatchObject({
      changed: false,
      noOp: true,
      summary: { mode: "manual", pausedBefore: true, pausedAfter: true },
    });
    expect(writer.patch).not.toHaveBeenCalled();
    expect(result.rollbackArgs).toEqual([]);
  });

  it("pauses active Deployment trigger entries without creating a backup annotation", async () => {
    const deployment = workload("Deployment");
    record(deployment.metadata?.annotations)["image.openshift.io/triggers"] = JSON.stringify([
      {
        from: { kind: "ImageStreamTag", name: "api:latest" },
        fieldPath: "spec.template.spec.containers[?(@.name==\"app\")].image",
        paused: false,
      },
    ]);
    const writer = mockWriter(deployment);
    const { client, close } = await connect(writer);
    closes.push(close);
    await client.callTool({
      name: "openshift_set_triggers",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        mode: "manual",
      },
    });
    const patch = writer.patch.mock.calls[0]?.[4] as Record<string, unknown>;
    const annotations = record(record(patch["metadata"])["annotations"]);
    const triggers = JSON.parse(String(annotations["image.openshift.io/triggers"])) as Record<string, unknown>[];
    expect(triggers).toEqual([
      expect.objectContaining({ paused: true }),
    ]);
    expect(annotations).not.toHaveProperty("raven.openshift.io/image-triggers-backup");
  });

  it("resumes all paused Deployment trigger entries without using the old backup path", async () => {
    const deployment = workload("Deployment");
    record(deployment.metadata?.annotations)["image.openshift.io/triggers"] = JSON.stringify([
      { from: { kind: "ImageStreamTag", name: "api:latest" }, paused: true },
      { from: { kind: "ImageStreamTag", name: "sidecar:latest" }, paused: true },
    ]);
    const writer = mockWriter(deployment);
    const { client, close } = await connect(writer);
    closes.push(close);
    await client.callTool({
      name: "openshift_set_triggers",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        mode: "automatic",
      },
    });
    const patch = writer.patch.mock.calls[0]?.[4] as Record<string, unknown>;
    const annotations = record(record(patch["metadata"])["annotations"]);
    const triggers = JSON.parse(String(annotations["image.openshift.io/triggers"])) as Record<string, unknown>[];
    expect(triggers.every((trigger) => trigger["paused"] === false)).toBe(true);
  });

  it("refuses mixed paused and automatic Deployment triggers", async () => {
    const deployment = workload("Deployment");
    record(deployment.metadata?.annotations)["image.openshift.io/triggers"] = JSON.stringify([
      { from: { kind: "ImageStreamTag", name: "api:latest" }, paused: true },
      { from: { kind: "ImageStreamTag", name: "sidecar:latest" }, paused: false },
    ]);
    const writer = mockWriter(deployment);
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_triggers",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        mode: "manual",
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/mixed set of paused and automatic image triggers/);
    expect(writer.patch).not.toHaveBeenCalled();
  });

  it("uses the native DeploymentConfig instantiate subresource for restart", async () => {
    const writer = mockWriter(workload("DeploymentConfig"));
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_rollout_restart",
      arguments: { namespace: "app-dev", kind: "DeploymentConfig", name: "api" },
    })));
    expect(result.operation).toBe("rollout-restart-native-deploymentconfig");
    expect(writer.createSubresource).toHaveBeenCalledWith(
      "apps.openshift.io/v1",
      "DeploymentConfig",
      "api",
      "app-dev",
      "instantiate",
      expect.objectContaining({ kind: "DeploymentRequest", latest: true, force: true }),
      true,
    );
  });

  it("uses a restart annotation for Deployment and does not change its image", async () => {
    const before = workload("Deployment");
    const writer = mockWriter(before);
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_rollout_restart",
      arguments: { namespace: "app-dev", kind: "Deployment", name: "api" },
    })));
    expect(result.diff.some((entry: { path: string }) => entry.path.includes("restartedAt"))).toBe(true);
    const patch = writer.patch.mock.calls[0]?.[4] as Record<string, unknown>;
    const metadata = record(record(record(patch["spec"])["template"])["metadata"]);
    expect(record(metadata["annotations"])["kubectl.kubernetes.io/restartedAt"]).toBeTypeOf("string");
    expect(record(record(record(patch["spec"])["template"])["spec"])["containers"]).toBeUndefined();
    expect(writer.createSubresource).not.toHaveBeenCalled();
  });

  it("keeps Deployment restart confirmation deterministic across dry run and live apply", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer);
    closes.push(close);
    const args = { namespace: "app-dev", kind: "Deployment", name: "api" };
    const dry = JSON.parse(text(await client.callTool({
      name: "openshift_rollout_restart",
      arguments: args,
    })));
    const live = await client.callTool({
      name: "openshift_rollout_restart",
      arguments: { ...args, dryRun: false, confirm: dry.confirmation },
    });
    expect(live.isError).toBeFalsy();
    expect(writer.patch).toHaveBeenCalledTimes(2);
    expect(writer.patch.mock.calls[1]?.[4]).toEqual(writer.patch.mock.calls[0]?.[4]);
  });

  it("verifies source digest and refuses automatic tag rollout without override", async () => {
    const writer = mockWriter();
    const deployment = workload();
    record(deployment.metadata?.annotations)["image.openshift.io/triggers"] = JSON.stringify([{
      from: { kind: "ImageStreamTag", name: "api:latest" },
      fieldPath: "spec.template.spec.containers[?(@.name==\"app\")].image",
    }]);
    writer.get.mockResolvedValue({
      apiVersion: "image.openshift.io/v1",
      kind: "ImageStreamImage",
      metadata: { name: `source@${NEW_DIGEST}`, namespace: "app-test", resourceVersion: "3" },
    });
    writer.list.mockResolvedValue({ items: [deployment] });
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_tag_image",
      arguments: {
        sourceNamespace: "app-test",
        sourceImageStream: "source",
        sourceDigest: NEW_DIGEST,
        targetNamespace: "app-dev",
        targetImageStream: "api",
        targetTag: "latest",
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/automatic rollout/i);
    expect(writer.patch).not.toHaveBeenCalled();
  });

  it("derives tag rollback from the resolved image when tag.from is mutable", async () => {
    const writer = mockWriter();
    writer.list.mockResolvedValue({ items: [] });
    writer.get
      .mockResolvedValueOnce({
        apiVersion: "image.openshift.io/v1",
        kind: "ImageStreamImage",
        metadata: { name: `source@${NEW_DIGEST}`, resourceVersion: "3" },
      })
      .mockResolvedValueOnce({
        apiVersion: "image.openshift.io/v1",
        kind: "ImageStreamTag",
        metadata: {
          name: "api:latest",
          namespace: "app-dev",
          resourceVersion: "8",
        },
        tag: { from: { kind: "ImageStreamTag", name: "imported:stable" } },
        image: { metadata: { name: OLD_DIGEST } },
      });
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_tag_image",
      arguments: {
        sourceNamespace: "app-test",
        sourceImageStream: "source",
        sourceDigest: NEW_DIGEST,
        targetNamespace: "app-dev",
        targetImageStream: "api",
        targetTag: "latest",
      },
    })));
    expect(result.rollbackArgs[0]).toMatchObject({
      name: "openshift_tag_image",
      arguments: {
        sourceNamespace: "app-dev",
        sourceImageStream: "api",
        sourceDigest: OLD_DIGEST,
      },
    });
  });

  it("refuses a missing target tag with creation guidance", async () => {
    const writer = mockWriter();
    writer.list.mockResolvedValue({ items: [] });
    writer.get
      .mockResolvedValueOnce({
        apiVersion: "image.openshift.io/v1",
        kind: "ImageStreamImage",
        metadata: { name: `source@${NEW_DIGEST}` },
      })
      .mockRejectedValueOnce(new ApiException(404, "Not Found", "{}", {}));
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_tag_image",
      arguments: {
        sourceNamespace: "app-test",
        sourceImageStream: "source",
        sourceDigest: NEW_DIGEST,
        targetNamespace: "app-dev",
        targetImageStream: "api",
        targetTag: "latest",
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/does not exist.*Create the tag first/is);
    expect(writer.patch).not.toHaveBeenCalled();
  });

  it("warns about HPA control and refuses scale without force", async () => {
    const writer = mockWriter();
    writer.list.mockResolvedValue({
      items: [{
        apiVersion: "autoscaling/v2",
        kind: "HorizontalPodAutoscaler",
        metadata: { name: "api-hpa", namespace: "app-dev" },
        spec: { scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: "api" } },
      }],
    });
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_scale",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        replicas: 3,
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/HorizontalPodAutoscaler.*force=true/is);
  });

  it("does not miss an HPA on a later list page", async () => {
    const writer = mockWriter();
    writer.list
      .mockResolvedValueOnce({ items: [], continueToken: "next" })
      .mockResolvedValueOnce({
        items: [{
          apiVersion: "autoscaling/v2",
          kind: "HorizontalPodAutoscaler",
          metadata: { name: "api-hpa", namespace: "app-dev" },
          spec: { scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: "api" } },
        }],
      });
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_scale",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        replicas: 3,
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/HorizontalPodAutoscaler.*api-hpa/is);
  });

  it("enforces the replica cap and refuses scale-to-zero without force", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer);
    closes.push(close);
    const capped = await client.callTool({
      name: "openshift_scale",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        replicas: 11,
      },
    });
    expect(capped.isError).toBe(true);
    expect(text(capped)).toMatch(/OPENSHIFT_MAX_REPLICAS=10/);
    const zero = await client.callTool({
      name: "openshift_scale",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        replicas: 0,
      },
    });
    expect(zero.isError).toBe(true);
    expect(text(zero)).toMatch(/Scaling to zero is destructive.*force=true/is);
  });

  it("returns rollout status from a bounded read-only poll", async () => {
    const writer = mockWriter();
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_rollout_status",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        timeoutSeconds: 1,
      },
    })));
    expect(result).toMatchObject({ complete: true, desired: 2, ready: 2, available: 2 });
  });

  it("reports Deployment revision and resolved per-container image digests", async () => {
    const writer = mockWriter();
    writer.list.mockImplementation(async (_apiVersion: string, kind: string) => {
      if (kind === "ReplicaSet") {
        return {
          items: [{
            apiVersion: "apps/v1",
            kind: "ReplicaSet",
            metadata: {
              name: "api-12",
              namespace: "app-dev",
              annotations: { "deployment.kubernetes.io/revision": "12" },
              ownerReferences: [{ kind: "Deployment", name: "api" }],
            },
            spec: { template: { spec: { containers: [{ name: "app", image: "registry/api:latest" }] } } },
          }],
        };
      }
      if (kind === "Pod") {
        return {
          items: [{
            apiVersion: "v1",
            kind: "Pod",
            metadata: {
              name: "api-pod",
              namespace: "app-dev",
              ownerReferences: [{ kind: "ReplicaSet", name: "api-12" }],
            },
            status: {
              containerStatuses: [{ name: "app", imageID: `registry/api@${NEW_DIGEST}` }],
            },
          }],
        };
      }
      return { items: [] };
    });
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_rollout_status",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        timeoutSeconds: 1,
      },
    })));
    expect(result.revision).toBe(12);
    expect(result.containers).toEqual([{
      name: "app",
      image: "registry/api:latest",
      digest: NEW_DIGEST,
    }]);
  });

  it("reports DeploymentConfig status.latestVersion as the rollout revision", async () => {
    const dc = workload("DeploymentConfig");
    record(dc["status"])["latestVersion"] = 9;
    const writer = mockWriter(dc);
    writer.list.mockImplementation(async (_apiVersion: string, kind: string) => {
      if (kind === "ReplicationController") {
        return {
          items: [{
            apiVersion: "v1",
            kind: "ReplicationController",
            metadata: {
              name: "api-9",
              namespace: "app-dev",
              annotations: { "openshift.io/deployment-config.name": "api" },
            },
            spec: { template: { spec: { containers: [{ name: "app", image: `registry/api@${NEW_DIGEST}` }] } } },
          }],
        };
      }
      return { items: [] };
    });
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_rollout_status",
      arguments: {
        namespace: "app-dev",
        kind: "DeploymentConfig",
        name: "api",
        timeoutSeconds: 1,
      },
    })));
    expect(result.revision).toBe(9);
    expect(result.containers[0].digest).toBe(NEW_DIGEST);
  });

  it("keeps a rollout incomplete while old replicas remain", async () => {
    const rolling = workload();
    record(rolling["status"])["replicas"] = 3;
    record(rolling["status"])["updatedReplicas"] = 2;
    const writer = mockWriter(rolling);
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_rollout_status",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        timeoutSeconds: 1,
      },
    })));
    expect(result).toMatchObject({
      complete: false,
      reason: "timeout after 1s",
      replicas: 3,
      updated: 2,
    });
  });

  it("returns incomplete status on ProgressDeadlineExceeded for the observed generation", async () => {
    const failed = workload();
    record(failed["status"])["conditions"] = [{
      type: "Progressing",
      status: "False",
      reason: "ProgressDeadlineExceeded",
      message: "deployment exceeded its progress deadline",
    }];
    const writer = mockWriter(failed);
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_rollout_status",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        timeoutSeconds: 60,
      },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(text(result))).toMatchObject({
      complete: false,
      reason: "ProgressDeadlineExceeded",
      message: "deployment exceeded its progress deadline",
      desired: 2,
      ready: 2,
      available: 2,
    });
    expect(JSON.parse(text(result)).containers).toBeInstanceOf(Array);
    expect(JSON.parse(text(result)).recentEvents).toBeInstanceOf(Array);
  });

  it("ignores stale ProgressDeadlineExceeded until the controller observes the new generation", async () => {
    const stale = workload();
    record(stale.metadata)["generation"] = 4;
    record(stale["status"])["observedGeneration"] = 3;
    record(stale["status"])["conditions"] = [{
      type: "Progressing",
      status: "False",
      reason: "ProgressDeadlineExceeded",
      message: "old rollout deadline",
    }];
    const complete = workload();
    record(complete.metadata)["generation"] = 4;
    record(complete["status"])["observedGeneration"] = 4;
    record(complete["status"])["conditions"] = [{
      type: "Progressing",
      status: "True",
      reason: "NewReplicaSetAvailable",
    }];
    const writer = mockWriter(stale);
    writer.get.mockResolvedValueOnce(stale).mockResolvedValueOnce(complete);
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = JSON.parse(text(await client.callTool({
      name: "openshift_rollout_status",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        timeoutSeconds: 2,
      },
    })));
    expect(result.complete).toBe(true);
    expect(writer.get).toHaveBeenCalledTimes(2);
  });

  it("preflights RBAC and reports the missing verb/resource", async () => {
    const writer = mockWriter();
    writer.access.mockResolvedValueOnce({ allowed: false, verb: "patch", resource: "deployments", reason: "denied" });
    const { client, close } = await connect(writer);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${NEW_DIGEST}`,
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/missing RBAC: patch deployments/);
    expect(writer.get).not.toHaveBeenCalled();
  });

  it("fails closed when pre-write audit fails", async () => {
    const writer = mockWriter();
    const audit = mockAudit();
    const { client, close } = await connect(writer, audit);
    closes.push(close);
    const dry = JSON.parse(text(await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${NEW_DIGEST}`,
      },
    })));
    audit.append.mockRejectedValueOnce(new Error("disk full"));
    const live = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${NEW_DIGEST}`,
        dryRun: false,
        confirm: dry.confirmation,
      },
    });
    expect(live.isError).toBe(true);
    expect(text(live)).toMatch(/pre-write failed.*no cluster change/is);
    expect(writer.patch).toHaveBeenCalledTimes(1);
  });

  it("does not hide a dry-run 401 when its failure audit also fails", async () => {
    const writer = mockWriter();
    writer.patch.mockRejectedValueOnce(new ApiException(401, "Unauthorized", "{}", {}));
    const audit = mockAudit();
    audit.append.mockRejectedValue(new Error("audit unavailable"));
    const { client, close } = await connect(writer, audit);
    closes.push(close);
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: {
        namespace: "app-dev",
        kind: "Deployment",
        name: "api",
        container: "app",
        image: `registry.example/api@${NEW_DIGEST}`,
      },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/401.*oc login/is);
    expect(text(result)).not.toMatch(/audit unavailable/);
  });

  it("does not hide a live-write 401 when its failure audit also fails", async () => {
    const writer = mockWriter();
    const audit = mockAudit();
    const { client, close } = await connect(writer, audit);
    closes.push(close);
    const args = {
      namespace: "app-dev",
      kind: "Deployment",
      name: "api",
      container: "app",
      image: `registry.example/api@${NEW_DIGEST}`,
    };
    const dry = JSON.parse(text(await client.callTool({ name: "openshift_set_image", arguments: args })));
    writer.patch.mockRejectedValueOnce(new ApiException(401, "Unauthorized", "{}", {}));
    audit.append.mockImplementation(async (entry) => {
      if (entry.result === "failed") throw new Error("audit unavailable");
      return {};
    });
    const result = await client.callTool({
      name: "openshift_set_image",
      arguments: { ...args, dryRun: false, confirm: dry.confirmation },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/401.*oc login/is);
    expect(text(result)).not.toMatch(/audit unavailable/);
  });

  it("marks a successful write when completion audit fails and never logs a secret", async () => {
    const writer = mockWriter();
    const audit = mockAudit();
    const records: OpenShiftWriteAuditRecord[] = [];
    audit.append.mockImplementation(async (entry) => {
      records.push(entry);
      if (entry.result === "success") throw new Error("audit unavailable");
      return {};
    });
    const { client, close } = await connect(writer, audit);
    closes.push(close);
    const args = {
      namespace: "app-dev",
      kind: "Deployment",
      name: "api",
      container: "app",
      image: `registry.example/api@${NEW_DIGEST}`,
    };
    const dry = JSON.parse(text(await client.callTool({ name: "openshift_set_image", arguments: args })));
    const live = JSON.parse(text(await client.callTool({
      name: "openshift_set_image",
      arguments: { ...args, dryRun: false, confirm: dry.confirmation },
    })));
    expect(live.auditIncomplete).toBe(true);
    expect(live.rollbackArgs).toHaveLength(1);
    expect(JSON.stringify(records)).not.toContain("not-for-audit");
  });
});
