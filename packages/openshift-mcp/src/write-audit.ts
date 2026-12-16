import { PiScrubber, AuditLog } from "@nrs/auth";
import { redactSecrets, sanitizeObject } from "./sanitize.js";
import type { KubeObject, OpenShiftActor, OpenShiftClusterContext } from "./openshift-client.js";

export interface OpenShiftWriteAuditRecord {
  tool: string;
  actor: OpenShiftActor;
  context: string;
  cluster: string;
  namespace: string;
  resource: string;
  operation: string;
  dryRun: boolean;
  result: string;
  before?: unknown;
  after?: unknown;
  diff?: DiffEntry[];
  rollbackArgs?: { name: string; arguments: Record<string, unknown> }[];
  error?: string;
}

export interface DiffEntry {
  path: string;
  before?: unknown;
  after?: unknown;
}

export interface OpenShiftWriteAuditSink {
  append(record: OpenShiftWriteAuditRecord): Promise<unknown>;
}

const DROPPED_ANNOTATIONS = new Set(["kubectl.kubernetes.io/last-applied-configuration"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizedWriteState(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizedWriteState);
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "managedFields" || key === "resourceVersion" || key === "status") continue;
    if (key === "annotations" && isRecord(child)) {
      out[key] = Object.fromEntries(
        Object.entries(child).filter(([name]) => !DROPPED_ANNOTATIONS.has(name)),
      );
      continue;
    }
    out[key] = normalizedWriteState(child);
  }
  return out;
}

export function normalizedObjectState(object: KubeObject): unknown {
  return normalizedWriteState(sanitizeObject(object));
}

export function objectDiff(before: unknown, after: unknown, path = "$"): DiffEntry[] {
  if (Object.is(before, after)) return [];
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length === after.length) {
      return before.flatMap((item, index) => objectDiff(item, after[index], `${path}[${index}]`));
    }
    return [{ path, before, after }];
  }
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((key) =>
      objectDiff(before[key], after[key], `${path}.${key.replace(/~/g, "~0").replace(/\//g, "~1")}`),
    );
  }
  return [{ path, before, after }];
}

const pi = new PiScrubber();

export function auditSafeValue(value: unknown): unknown {
  const scrubbed = pi.scrubText(JSON.stringify(sanitizeObject(value)));
  return JSON.parse(scrubbed) as unknown;
}

export class OpenShiftWriteAudit implements OpenShiftWriteAuditSink {
  private readonly log: AuditLog<OpenShiftWriteAuditRecord>;

  constructor(dir?: string) {
    this.log = new AuditLog({ stream: "openshift-write", dir });
  }

  append(record: OpenShiftWriteAuditRecord): Promise<unknown> {
    return this.log.append({
      ...record,
      actor: record.actor,
      before: record.before === undefined ? undefined : auditSafeValue(record.before),
      after: record.after === undefined ? undefined : auditSafeValue(record.after),
      diff: record.diff === undefined ? undefined : auditSafeValue(record.diff) as DiffEntry[],
      rollbackArgs: record.rollbackArgs === undefined
        ? undefined
        : sanitizeObject(record.rollbackArgs),
      error: record.error === undefined ? undefined : pi.scrubText(redactSecrets(record.error)),
    });
  }

  contextRecord(
    actor: OpenShiftActor,
    context: OpenShiftClusterContext,
  ): Pick<OpenShiftWriteAuditRecord, "actor" | "context" | "cluster"> {
    return {
      actor,
      context: context.context,
      cluster: new URL(context.host).hostname,
    };
  }
}
