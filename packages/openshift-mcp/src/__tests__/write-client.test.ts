import { ApiException, KubeConfig } from "@kubernetes/client-node";
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { KubeOpenShiftWriter } from "../openshift-client.js";

async function startApi(): Promise<{
  server: Server;
  requests: { method: string; url: string; body: unknown }[];
  writer: KubeOpenShiftWriter;
}> {
  const requests: { method: string; url: string; body: unknown }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const body = bodyText ? JSON.parse(bodyText) : undefined;
      requests.push({ method: req.method ?? "", url: req.url ?? "", body });
      const path = (req.url ?? "").split("?")[0]!;
      let result: unknown;
      let status = 200;
      if (req.method === "GET" && path === "/apis/authentication.k8s.io/v1") {
        result = {
          kind: "APIResourceList",
          groupVersion: "authentication.k8s.io/v1",
          resources: [{ name: "selfsubjectreviews", kind: "SelfSubjectReview", namespaced: false, verbs: ["create"] }],
        };
      } else if (req.method === "GET" && path === "/apis/authorization.k8s.io/v1") {
        result = {
          kind: "APIResourceList",
          groupVersion: "authorization.k8s.io/v1",
          resources: [{ name: "selfsubjectaccessreviews", kind: "SelfSubjectAccessReview", namespaced: false, verbs: ["create"] }],
        };
      } else if (req.method === "GET" && path === "/apis/apps/v1") {
        result = {
          kind: "APIResourceList",
          groupVersion: "apps/v1",
          resources: [{ name: "deployments", kind: "Deployment", namespaced: true, verbs: ["get", "patch"] }],
        };
      } else if (req.method === "GET" && path === "/apis/apps.openshift.io/v1") {
        result = {
          kind: "APIResourceList",
          groupVersion: "apps.openshift.io/v1",
          resources: [{ name: "deploymentconfigs", kind: "DeploymentConfig", namespaced: true, verbs: ["get", "patch"] }],
        };
      } else if (req.method === "GET" && path === "/apis/user.openshift.io/v1") {
        result = {
          kind: "APIResourceList",
          groupVersion: "user.openshift.io/v1",
          resources: [{ name: "users", kind: "User", namespaced: false, verbs: ["get"] }],
        };
      } else if (req.method === "POST" && path === "/apis/authentication.k8s.io/v1/selfsubjectreviews") {
        status = 403;
        result = { kind: "Status", message: "recent cluster required" };
      } else if (req.method === "GET" && path === "/apis/user.openshift.io/v1/users/~") {
        result = { apiVersion: "user.openshift.io/v1", kind: "User", metadata: { name: "verified-actor" } };
      } else if (req.method === "POST" && path === "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews") {
        result = {
          apiVersion: "authorization.k8s.io/v1",
          kind: "SelfSubjectAccessReview",
          status: { allowed: true },
        };
      } else if (req.method === "PATCH" && path === "/apis/apps/v1/namespaces/app-dev/deployments/api") {
        result = {
          apiVersion: "apps/v1",
          kind: "Deployment",
          metadata: { name: "api", namespace: "app-dev", resourceVersion: "11" },
          spec: body,
        };
      } else if (
        req.method === "POST" &&
        path === "/apis/apps.openshift.io/v1/namespaces/app-dev/deploymentconfigs/api/instantiate"
      ) {
        result = {
          apiVersion: "v1",
          kind: "ReplicationController",
          metadata: { name: "api-5", namespace: "app-dev" },
        };
      } else {
        status = 404;
        result = { kind: "Status", message: `Unhandled ${req.method} ${path}` };
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const kc = new KubeConfig();
  kc.loadFromOptions({
    clusters: [{
      name: "c",
      server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      skipTLSVerify: true,
    }],
    users: [{ name: "u", token: "test-token" }],
    contexts: [{ name: "ctx", cluster: "c", user: "u" }],
    currentContext: "ctx",
  });
  return { server, requests, writer: new KubeOpenShiftWriter(kc) };
}

describe("KubeOpenShiftWriter", () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });

  it("falls back from SelfSubjectReview to OpenShift users/~ for actor identity", async () => {
    const started = await startApi();
    server = started.server;
    await expect(started.writer.actor()).resolves.toEqual({ username: "verified-actor" });
    expect(started.requests.some((request) => request.url.endsWith("/selfsubjectreviews"))).toBe(true);
    expect(started.requests.some((request) => request.url.endsWith("/users/~"))).toBe(true);
  });

  it("rethrows an expired-login 401 from actor lookup unwrapped", async () => {
    server = createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ kind: "Status", code: 401, message: "Unauthorized" }));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const kc = new KubeConfig();
    kc.loadFromOptions({
      clusters: [{ name: "c", server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, skipTLSVerify: true }],
      users: [{ name: "u", token: "expired" }],
      contexts: [{ name: "ctx", cluster: "c", user: "u" }],
      currentContext: "ctx",
    });
    const error = await new KubeOpenShiftWriter(kc).actor().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiException);
    expect(error).toMatchObject({ code: 401 });
  });

  it("preserves a SelfSubjectReview 401 when the OpenShift users fallback fails differently", async () => {
    server = createServer((req, res) => {
      if (req.method === "GET" && (req.url ?? "").split("?")[0] === "/apis/authentication.k8s.io/v1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          kind: "APIResourceList",
          groupVersion: "authentication.k8s.io/v1",
          resources: [{ name: "selfsubjectreviews", kind: "SelfSubjectReview", namespaced: false, verbs: ["create"] }],
        }));
        return;
      }
      if (req.method === "POST" && (req.url ?? "").split("?")[0]?.endsWith("/selfsubjectreviews")) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ kind: "Status", code: 401, message: "Unauthorized" }));
        return;
      }
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ kind: "Status", code: 403, message: "Forbidden" }));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const kc = new KubeConfig();
    kc.loadFromOptions({
      clusters: [{ name: "c", server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, skipTLSVerify: true }],
      users: [{ name: "u", token: "expired" }],
      contexts: [{ name: "ctx", cluster: "c", user: "u" }],
      currentContext: "ctx",
    });
    const error = await new KubeOpenShiftWriter(kc).actor().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiException);
    expect(error).toMatchObject({ code: 401 });
  });

  it("performs SSAR and sends patch/create writes through native API requests", async () => {
    const started = await startApi();
    server = started.server;
    await expect(started.writer.access({
      apiVersion: "apps/v1",
      kind: "Deployment",
      namespace: "app-dev",
      verb: "patch",
      name: "api",
    })).resolves.toMatchObject({ allowed: true, resource: "deployments", verb: "patch" });

    await started.writer.patch(
      "apps/v1",
      "Deployment",
      "api",
      "app-dev",
      {
        metadata: { resourceVersion: "10" },
        spec: { paused: true },
      },
      true,
    );
    await started.writer.createSubresource(
      "apps.openshift.io/v1",
      "DeploymentConfig",
      "api",
      "app-dev",
      "instantiate",
      {
        apiVersion: "apps.openshift.io/v1",
        kind: "DeploymentRequest",
        name: "api",
        latest: true,
        force: true,
      },
      true,
    );

    expect(started.requests).toEqual(expect.arrayContaining([
      expect.objectContaining({
        method: "POST",
        url: "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
        body: expect.objectContaining({
          spec: {
            resourceAttributes: expect.objectContaining({
              group: "apps",
              resource: "deployments",
              namespace: "app-dev",
              verb: "patch",
              name: "api",
            }),
          },
        }),
      }),
      expect.objectContaining({ method: "PATCH", url: expect.stringContaining("/deployments/api?dryRun=All") }),
      expect.objectContaining({
        method: "POST",
        url: expect.stringContaining("/deploymentconfigs/api/instantiate?dryRun=All"),
      }),
    ]));
    const patchRequest = started.requests.find((request) => request.method === "PATCH");
    expect(patchRequest?.url).not.toMatch(/[?&]force=/);
  });
});
