import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditSafeValue, OpenShiftWriteAudit } from "../write-audit.js";

describe("OpenShift write audit", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("keeps verified actor identity but redacts secret-shaped values", async () => {
    dir = mkdtempSync(join(tmpdir(), "raven-openshift-audit-"));
    const audit = new OpenShiftWriteAudit(dir);
    await audit.append({
      tool: "openshift_set_image",
      actor: { username: "verified-actor", groups: ["developers"] },
      context: "ctx",
      cluster: "api.example.test",
      namespace: "app-dev",
      resource: "apps/v1|app-dev|Deployment/api",
      operation: "set-image",
      dryRun: true,
      result: "dry-run",
      before: {
        spec: {
          containers: [{
            name: "app",
            env: [{ name: "DB_PASSWORD", value: "not-for-audit" }],
            command: ["app", "--api-token=top-secret"],
          }],
        },
      },
      after: { image: `registry/api@sha256:${"1".repeat(64)}` },
      diff: [{ path: "$.spec", before: "DB_PASSWORD=not-for-audit", after: "[REDACTED]" }],
      rollbackArgs: [],
    });

    const [file] = readdirSync(dir);
    const line = readFileSync(join(dir, file!), "utf8");
    expect(line).toContain("verified-actor");
    expect(line).not.toContain("not-for-audit");
    expect(line).not.toContain("top-secret");
    expect(JSON.parse(line)).toMatchObject({
      tool: "openshift_set_image",
      actor: { username: "verified-actor" },
      result: "dry-run",
    });
  });

  it("keeps credential-named keys of a workload parseable", () => {
    const podSpec = {
      automountServiceAccountToken: false,
      volumes: [{ name: "tls", secret: { secretName: "api-tls" } }],
      containers: [{ name: "app", image: `registry/api@sha256:${"2".repeat(64)}` }],
    };
    expect(auditSafeValue({ spec: podSpec })).toEqual({ spec: podSpec });
  });
});
