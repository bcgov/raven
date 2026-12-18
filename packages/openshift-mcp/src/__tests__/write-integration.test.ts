import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadOpenShiftWriteConfig } from "../config.js";
import { KubeOpenShiftWriter } from "../openshift-client.js";
import { createOpenShiftServer } from "../server.js";

const namespace = process.env["RAVEN_OPENSHIFT_IT_NAMESPACE"];
const workload = process.env["RAVEN_OPENSHIFT_IT_NAME"];
const container = process.env["RAVEN_OPENSHIFT_IT_CONTAINER"];
const image = process.env["RAVEN_OPENSHIFT_IT_DIGEST"];
const enabled = namespace && workload && container && image;

describe.skipIf(!enabled)("OpenShift guarded-write integration", () => {
  it("performs a server-side dry run only in the explicitly named disposable namespace", async () => {
    const writer = new KubeOpenShiftWriter();
    const host = new URL(writer.clusterContext().host).hostname;
    const config = loadOpenShiftWriteConfig({
      OPENSHIFT_ALLOWED_NAMESPACES: namespace!,
      OPENSHIFT_WRITE_ENABLED: "true",
      OPENSHIFT_WRITE_TOOLSETS: "rollout",
      OPENSHIFT_ALLOWED_CLUSTER_HOSTS: host,
      OPENSHIFT_CONFIRM_TTL_SECONDS: "60",
    });
    const server = createOpenShiftServer({ writer, writeConfig: config });
    const client = new Client({ name: "openshift-write-integration", version: "0.0.0" }, { capabilities: {} });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({
        name: "openshift_set_image",
        arguments: {
          namespace: namespace!,
          kind: process.env["RAVEN_OPENSHIFT_IT_KIND"] === "DeploymentConfig" ? "DeploymentConfig" : "Deployment",
          name: workload!,
          container: container!,
          image: image!,
          dryRun: true,
        },
      });
      expect(result.isError).toBeFalsy();
      const content = (result.content as { type: string; text: string }[])[0];
      expect(content?.type).toBe("text");
      expect((content as { text: string }).text).toContain("\"confirmation\"");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

describe.skipIf(!namespace)("OpenShift real dry-run integration", () => {
  it("sends a server-side dry-run merge patch against the named disposable namespace", async () => {
    const writer = new KubeOpenShiftWriter();
    const deployments = await writer.list("apps/v1", "Deployment", {
      namespace: namespace!,
      limit: 1,
    });
    const deploymentConfigs = deployments.items.length === 0
      ? await writer.list("apps.openshift.io/v1", "DeploymentConfig", {
          namespace: namespace!,
          limit: 1,
        })
      : { items: [] };
    const object = deployments.items[0] ?? deploymentConfigs.items[0];
    if (!object?.metadata?.name || !object.metadata.resourceVersion) {
      throw new Error(
        `RAVEN_OPENSHIFT_IT_NAMESPACE='${namespace}' must contain at least one Deployment or DeploymentConfig with resourceVersion for the dry-run patch test.`,
      );
    }
    const kind = object.kind === "DeploymentConfig" ? "DeploymentConfig" : "Deployment";
    const apiVersion = kind === "DeploymentConfig" ? "apps.openshift.io/v1" : "apps/v1";
    const result = await writer.patch(
      apiVersion,
      kind,
      object.metadata.name,
      namespace!,
      {
        metadata: {
          resourceVersion: object.metadata.resourceVersion,
          annotations: {
            "raven.openshift.io/integration-dry-run": new Date().toISOString(),
          },
        },
      },
      true,
    );
    expect(result.metadata?.name).toBe(object.metadata.name);
    expect(result.metadata?.namespace).toBe(namespace);
  });
});
