import { randomUUID } from "node:crypto";
import { ApiException } from "@kubernetes/client-node";
import {
  assertAllowedClusterHost,
  assertAllowedWriteKind,
  assertToolsetEnabled,
  type OpenShiftWriteConfig,
  type OpenShiftWriteToolset,
} from "./config.js";
import type {
  KubeObject,
  OpenShiftActor,
  OpenShiftClusterContext,
  OpenShiftWriter,
} from "./openshift-client.js";
import {
  normalizedObjectState,
  objectDiff,
  type OpenShiftWriteAuditSink,
  type DiffEntry,
} from "./write-audit.js";

export interface WriteTarget {
  apiVersion: string;
  kind: string;
  namespace: string;
  name: string;
}

export interface WritePlan {
  target: WriteTarget;
  operation: string;
  verb: string;
  subresource?: string;
  beforeObject: KubeObject;
  predictedObject: KubeObject;
  beforeState?: unknown;
  afterState?: unknown;
  forceChange?: boolean;
  rollbackArgs: RollbackStep[];
  access?: AccessRequirement[];
  apply(dryRun: boolean): Promise<KubeObject>;
  readAfter?(): Promise<KubeObject>;
  summary?: Record<string, unknown>;
}

export interface RollbackStep {
  name: string;
  arguments: Record<string, unknown>;
}

export interface AccessRequirement {
  apiVersion: string;
  kind: string;
  namespace: string;
  verb: string;
  name?: string;
  subresource?: string;
}

export interface WriteCallOptions {
  dryRun: boolean;
  confirm?: string;
}

export interface WriteToolResult {
  operation: string;
  target: WriteTarget;
  dryRun: boolean;
  changed: boolean;
  noOp: boolean;
  confirmation?: string;
  expiresAt?: string;
  before: unknown;
  after: unknown;
  diff: DiffEntry[];
  rollbackArgs: RollbackStep[];
  actor: OpenShiftActor;
  cluster: string;
  audit: { state: "recorded" | "incomplete" | "failed" };
  auditIncomplete?: boolean;
  readbackIncomplete?: boolean;
  readbackError?: string;
  summary?: Record<string, unknown>;
}

interface StoredConfirmation {
  token: string;
  actor: string;
  cluster: string;
  targetKey: string;
  operation: string;
  resourceVersion: string;
  expectedBefore: string;
  expectedAfter: string;
  expiresAt: number;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
    }
    return item;
  });
}

function targetKey(target: WriteTarget): string {
  return `${target.apiVersion}|${target.namespace}|${target.kind}/${target.name}`;
}

export class WriteGuard {
  private readonly confirmations = new Map<string, StoredConfirmation>();

  constructor(
    private readonly config: OpenShiftWriteConfig,
    private readonly writer: OpenShiftWriter,
    private readonly audit: OpenShiftWriteAuditSink,
    private readonly now: () => number = Date.now,
  ) {}

  async prepare(
    tool: string,
    toolset: OpenShiftWriteToolset,
    preparePlan: (writer: OpenShiftWriter, actor: OpenShiftActor) => Promise<WritePlan>,
  ): Promise<{
    actor: OpenShiftActor;
    context: OpenShiftClusterContext;
    plan: WritePlan;
    before: unknown;
    after: unknown;
  }> {
    assertToolsetEnabled(this.config, toolset);
    const context = this.writer.clusterContext();
    assertAllowedClusterHost(this.config, context.host);
    const actor = await this.writer.actor();
    const plan = await preparePlan(this.writer, actor);
    assertAllowedWriteKind(plan.target.apiVersion, plan.target.kind, this.config);
    if (!this.config.allowedNamespaces.includes(plan.target.namespace)) {
      throw new Error(
        `Namespace '${plan.target.namespace}' is not in OPENSHIFT_ALLOWED_NAMESPACES. Allowed: ${this.config.allowedNamespaces.join(", ")}`,
      );
    }
    if (!(await this.writer.isNamespaced(plan.target.apiVersion, plan.target.kind))) {
      throw new Error(`${plan.target.kind} is cluster-scoped; OpenShift writes are namespaced only.`);
    }
    const requiredAccess = [
      {
        apiVersion: plan.target.apiVersion,
        kind: plan.target.kind,
        namespace: plan.target.namespace,
        name: plan.target.name,
        verb: plan.verb,
        subresource: plan.subresource,
      },
      ...(plan.access ?? []),
    ];
    const denied = (await Promise.all(requiredAccess.map((requirement) => this.writer.access(requirement))))
      .find((review) => !review.allowed);
    if (denied) {
      throw new Error(
        `missing RBAC: ${denied.verb} ${denied.resource}` +
          (denied.reason ? ` (${denied.reason})` : "") +
          `. Add the minimum namespaced Role permission and retry.`,
      );
    }
    const before = plan.beforeState ?? normalizedObjectState(plan.beforeObject);
    const after = plan.afterState ?? normalizedObjectState(plan.predictedObject);
    return { actor, context, plan, before, after };
  }

  async execute(
    tool: string,
    toolset: OpenShiftWriteToolset,
    options: WriteCallOptions,
    preparePlan: (writer: OpenShiftWriter, actor: OpenShiftActor) => Promise<WritePlan>,
  ): Promise<WriteToolResult> {
    const prepared = await this.prepare(tool, toolset, preparePlan);
    const { actor, context, plan, before, after } = prepared;
    const diff = objectDiff(before, after);
    const changed = plan.forceChange === true || diff.length > 0;
    const resourceVersion = String(plan.beforeObject.metadata?.resourceVersion ?? "");
    if (!resourceVersion) throw new Error("The target resource has no resourceVersion; refuse write without optimistic locking.");
    const cluster = new URL(context.host).hostname.toLowerCase();
    const base = {
      tool,
      actor,
      context: context.context,
      cluster,
      namespace: plan.target.namespace,
      resource: targetKey(plan.target),
      operation: plan.operation,
      dryRun: options.dryRun,
      before,
      after,
      diff,
      rollbackArgs: plan.rollbackArgs,
    };

    // Verify and consume a supplied token before the no-op shortcut so a used,
    // expired, or mismatched token is never reported as a successful live call.
    const stored =
      !options.dryRun && options.confirm
        ? this.verifyConfirmation(options.confirm, {
            actor: actor.username,
            cluster,
            targetKey: targetKey(plan.target),
            operation: plan.operation,
            resourceVersion,
            expectedBefore: canonical(before),
            expectedAfter: canonical(after),
          })
        : undefined;

    if (!changed) {
      await this.audit.append({ ...base, result: "no-op" });
      return {
        operation: plan.operation,
        target: plan.target,
        dryRun: options.dryRun,
        changed: false,
        noOp: true,
        before,
        after,
        diff,
        rollbackArgs: plan.rollbackArgs,
        actor,
        cluster,
        audit: { state: "recorded" },
        summary: plan.summary,
      };
    }

    if (options.dryRun) {
      let serverAfter: unknown;
      try {
        const result = await plan.apply(true);
        serverAfter = normalizedObjectState(result);
      } catch (error) {
        try {
          await this.audit.append({
            ...base,
            result: "dry-run-failed",
            error: error instanceof Error ? error.message : String(error),
          });
        } catch {
          if (!(error instanceof ApiException) || error.code !== 401) {
            throw new Error(
              `${error instanceof Error ? error.message : String(error)} ` +
                "The dry-run failure audit also failed.",
            );
          }
        }
        throw error;
      }
      const token = `raven-confirm-${randomUUID()}`;
      const expiresAt = this.now() + this.config.confirmationTtlMs;
      this.confirmations.set(token, {
        token,
        actor: actor.username,
        cluster,
        targetKey: targetKey(plan.target),
        operation: plan.operation,
        resourceVersion,
        expectedBefore: canonical(before),
        expectedAfter: canonical(after),
        expiresAt,
      });
      for (const [key, value] of this.confirmations) {
        if (value.expiresAt <= this.now()) this.confirmations.delete(key);
      }
      await this.audit.append({ ...base, result: "dry-run" });
      return {
        operation: plan.operation,
        target: plan.target,
        dryRun: true,
        changed: true,
        noOp: false,
        confirmation: token,
        expiresAt: new Date(expiresAt).toISOString(),
        before,
        after: serverAfter,
        diff: objectDiff(before, serverAfter),
        rollbackArgs: plan.rollbackArgs,
        actor,
        cluster,
        audit: { state: "recorded" },
        summary: plan.summary,
      };
    }

    if (!stored) throw new Error("Live write requires the current confirm token returned by the matching dry run.");

    const liveContext = this.writer.clusterContext();
    const liveHost = assertAllowedClusterHost(this.config, liveContext.host);
    if (
      liveContext.context !== context.context ||
      liveHost.hostname.toLowerCase() !== cluster ||
      liveContext.kubeconfigUser !== context.kubeconfigUser
    ) {
      throw new Error("The active OpenShift cluster context or user changed after the dry run. Run a new dry run.");
    }

    try {
      await this.audit.append({ ...base, result: "applying" });
    } catch (error) {
      throw new Error(
        `Audit pre-write failed; no cluster change was applied. ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let applied: KubeObject;
    try {
      applied = await plan.apply(false);
    } catch (error) {
      try {
        await this.audit.append({
          ...base,
          result: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      } catch {
        if (error instanceof ApiException && error.code === 401) throw error;
        // The primary API failure is returned; the audit failure is included explicitly.
        throw new Error(
          `${error instanceof Error ? error.message : String(error)} ` +
            "The completion audit also failed; treat the operation as having unknown persisted state and inspect the resource.",
        );
      }
      throw error;
    }
    let actualAfter: unknown = normalizedObjectState(applied);
    let readbackError: string | undefined;
    if (plan.readAfter) {
      try {
        actualAfter = normalizedObjectState(await plan.readAfter());
      } catch (error) {
        readbackError = error instanceof Error ? error.message : String(error);
        if (error instanceof ApiException && error.code === 401) {
          try {
            await this.audit.append({
              ...base,
              after,
              diff,
              result: "success-readback-unauthorized",
              error: readbackError,
            });
          } catch {
            // An audit failure must not hide the expired login.
          }
          throw error;
        }
        actualAfter = after;
      }
    }
    const result: WriteToolResult = {
      operation: plan.operation,
      target: plan.target,
      dryRun: false,
      changed: true,
      noOp: false,
      before,
      after: actualAfter,
      diff: objectDiff(before, actualAfter),
      rollbackArgs: plan.rollbackArgs,
      actor,
      cluster,
      audit: { state: "recorded" },
      summary: plan.summary,
    };
    if (readbackError) {
      result.readbackIncomplete = true;
      result.readbackError = readbackError;
    }
    try {
      await this.audit.append({
        ...base,
        after: actualAfter,
        diff: result.diff,
        result: readbackError ? "success-readback-incomplete" : "success",
        error: readbackError,
      });
    } catch {
      result.audit = { state: "incomplete" };
      result.auditIncomplete = true;
    }
    return result;
  }

  private verifyConfirmation(
    token: string,
    expected: Omit<StoredConfirmation, "token" | "expiresAt">,
  ): StoredConfirmation {
    const stored = this.consume(token);
    if (!stored) throw new Error("Live write requires the current confirm token returned by the matching dry run.");
    if (stored.expiresAt < this.now()) throw new Error("Confirmation token expired; run a new dry run.");
    if (
      stored.actor !== expected.actor ||
      stored.cluster !== expected.cluster ||
      stored.targetKey !== expected.targetKey
    ) {
      throw new Error("Confirmation token is bound to a different verified actor, cluster, or resource.");
    }
    if (
      stored.operation !== expected.operation ||
      stored.resourceVersion !== expected.resourceVersion ||
      stored.expectedBefore !== expected.expectedBefore ||
      stored.expectedAfter !== expected.expectedAfter
    ) {
      throw new Error("The resource or requested transition changed after the dry run. Run a new dry run.");
    }
    return stored;
  }

  private consume(token: string): StoredConfirmation | undefined {
    const stored = this.confirmations.get(token);
    if (!stored) return undefined;
    this.confirmations.delete(token);
    return stored;
  }
}
