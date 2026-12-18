# @nrs/openshift-mcp

MCP server for OpenShift. Reads are always available. Guarded writes are off by default and must be enabled by name through `OPENSHIFT_WRITE_TOOLSETS`. The server lets an assistant inspect projects, pods, logs, events and workload objects, map image digests to running workloads, and—when explicitly enabled—perform narrow rollout and scale operations.

## Authentication

The server reuses the kubeconfig written by `oc login` (`~/.kube/config` or `KUBECONFIG`). No token is stored in `~/.raven/.env`.

| Variable | Purpose |
|----------|---------|
| `KUBECONFIG` | kubeconfig path(s); default `~/.kube/config` |
| `OPENSHIFT_CONTEXT` | kubeconfig context to use instead of the current one |
| `OPENSHIFT_ALLOWED_NAMESPACES` | **Required.** Comma-separated projects the tools may read; any other namespace, and cluster-scoped kinds, are refused. The server exits at startup when it is missing or lists no projects |
| `OPENSHIFT_ALLOW_INSECURE_TLS` | `true` accepts a kubeconfig with `insecure-skip-tls-verify` (refused by default) |
| `OPENSHIFT_WRITE_ENABLED` | Must be exactly `true` to execute a write. Default `false` |
| `OPENSHIFT_WRITE_TOOLSETS` | Comma-separated enabled write toolsets. Phase 1 values: `rollout`, `scale`; blank registers no write tools |
| `OPENSHIFT_ALLOWED_CLUSTER_HOSTS` | Optional comma-separated exact API host names; no schemes, ports, suffixes or wildcards |
| `OPENSHIFT_DENIED_KINDS` | Additional kind names to deny; this can tighten but never remove the fixed deny-list |
| `OPENSHIFT_MAX_REPLICAS` | Optional positive replica ceiling for `openshift_scale` |
| `OPENSHIFT_CONFIRM_TTL_SECONDS` | Confirmation-token lifetime, 1–300 seconds; default 300 |
| `RAVEN_OPENSHIFT_AUDIT_DIR` | Optional audit directory; default `~/.raven/audit` |

## Tools

By default the server is read-only: the tools below are annotated `readOnlyHint: true` and issue only HTTP GET requests.

| Tool | Purpose |
|------|---------|
| `openshift_list_projects` | Projects visible to the identity (filtered to the allowlist) |
| `openshift_list_pods` | Pods with phase, readiness, restarts, owners, images and resolved digests |
| `openshift_get_pod` | One pod's sanitized spec and status |
| `openshift_find_pods_by_image` | Pods whose image or digest matches a value (for example a Sysdig digest) |
| `openshift_list_events` | Recent events, newest first, filterable by object or Warning type |
| `openshift_get_pod_logs` | Tail of a container's logs (max 2,000 lines / 256 KiB), PI-scrubbed |
| `openshift_list_resources` | Objects of any permitted kind, with label/field selectors |
| `openshift_get_resource` | One object of any permitted kind |
| `openshift_rollout_status` | Wait for one Deployment or DeploymentConfig to become ready, with bounded timeout and recent events |

The following write tools (`readOnlyHint: false`) are registered only when `OPENSHIFT_WRITE_ENABLED=true` and their toolset is named in `OPENSHIFT_WRITE_TOOLSETS`:

| Toolset | Tool | Purpose |
|---------|------|---------|
| `rollout` | `openshift_set_image` | Set one container to an immutable `sha256` digest |
| `rollout` | `openshift_tag_image` | Point an existing ImageStream tag at a verified digest |
| `rollout` | `openshift_set_triggers` | Switch image triggers between manual and automatic |
| `rollout` | `openshift_rollout_pause` / `openshift_rollout_resume` | Pause or resume one workload rollout |
| `rollout` | `openshift_rollout_restart` | Restart with a Deployment annotation or the native DeploymentConfig instantiate API |
| `rollout` | `openshift_rollout_undo` | Roll back to an explicit revision or digest |
| `scale` | `openshift_scale` | Set replicas, with HPA and scale-to-zero guards |

DeploymentConfig remains supported for existing workloads but is deprecated in recent OpenShift releases. Prefer `Deployment` in new configurations and examples.

## Safety controls

- With write toolsets disabled (the default), no create, update, patch, delete, exec, port-forward or scale tools are registered. The opt-in `rollout` and `scale` toolsets change only image, trigger, pause, restart, rollback and replica fields on allowed workloads; there are still no create, delete, exec or port-forward tools.
- Secrets, ServiceAccounts and the RBAC, OAuth, user, authentication and security-context-constraint API groups are always refused before any cluster call.
- `OPENSHIFT_ALLOWED_NAMESPACES` is required, so every read names an allowed project. Cluster-scoped kinds (Node, Project, …) are refused by `openshift_list_resources` and `openshift_get_resource`, even when an allowed namespace is supplied.
- `managedFields`, last-applied annotations, PEM private keys, passwords in URLs (`scheme://user:password@host`), the value after a credential-like flag in `command`/`args` (`--password x`, `--api-token=x`), and values of credential-like fields (any `{name, value}` entry such as env, Template parameters, build arguments or Tekton params; labels; ConfigMap `data.password`; Route `spec.tls.key`; annotations; …) are removed from output. Non-secret `key` fields such as tolerations and label-selector keys are kept. Secrets embedded in other objects (for example a Template's `objects`) keep only their name and type.
- All output passes through `PiScrubber`. Only cluster-generated identifiers (object names, UIDs, images, digests) are exempt; user-controlled fields such as ConfigMap data and annotations are always scrubbed.
- Output is capped at 100,000 characters. `openshift_list_resources` and `openshift_list_pods` shrink the page and return a `continue` token; logs keep the newest lines and mark the cut at the top.
- `openshift_find_pods_by_image` matches init, regular and ephemeral (debug) containers. It scans at most 5,000 pods in total, returns at most 50 matches with `totalMatches` and `truncated`, and lists the namespaces it did not finish. `openshift_list_events` scans up to 5,000 events before choosing the newest.
- After a 401, the next call reloads the kubeconfig, so a fresh `oc login` takes effect without restarting the server.

MCP-side filtering is defence in depth, not authorization. Use an identity bound to the built-in `view` role in only the projects you need, for example:

```sh
oc adm policy add-role-to-user view <user> -n <project>
```

`view` excludes Secrets and cannot modify anything.

## Guarded write model

The normal Raven configuration remains **read-only**. A write toolset is both unregistered and unusable until it is listed in `OPENSHIFT_WRITE_TOOLSETS`; `OPENSHIFT_WRITE_ENABLED` must also be exactly `true` for a live or dry-run write tool call.

Every write:

1. rereads the active kubeconfig context and checks the optional exact API-host allow-list;
2. verifies the actor through `SelfSubjectReview`, falling back to the OpenShift `users/~` API;
3. requires an allowed namespace and namespaced kind;
4. performs `SelfSubjectAccessReview` before the dry run and returns `missing RBAC: <verb> <resource>` when permission is absent;
5. reads the current object and compares its `resourceVersion`;
6. defaults `dryRun` to `true`, calls the Kubernetes/OpenShift server-side dry run, and returns normalized `before`, predicted `after`, a diff, and digest-based rollback tool arguments where applicable; and
7. requires the single-use confirmation token returned by that dry run for a live call.

Confirmation tokens are kept in memory only, expire in at most five minutes, and are bound to the verified actor, cluster host, target, operation, `resourceVersion`, and from-to state. A server restart, expiry, mismatch, or intervening resource update invalidates the token.

Image deploy and tag operations accept only `sha256:<64 lowercase hex>` or `repo@sha256:<64 lowercase hex>`. `openshift_tag_image` verifies the source digest in the source ImageStream, requires both namespaces in the allow-list, and refuses an automatic-trigger rollout unless `allowTriggeredRollout: true`. Scale checks HPA ownership and the optional replica cap; HPA overrides and scale-to-zero require `force: true`.

`OPENSHIFT_DENIED_KINDS` may add denials but cannot permit the fixed denials, including Namespace/Project, RBAC, CRDs, SecurityContextConstraints, Secrets, ServiceAccounts/token access, webhooks, or cluster-scoped resources. Raven uses the Kubernetes/OpenShift client directly; no shell command, `oc`, `kubectl`, arbitrary exec, secret, RBAC, route, or network mutation tool is created.

## Audit

Each write attempt is recorded in an `openshift-write` hash-chained JSONL stream under `RAVEN_OPENSHIFT_AUDIT_DIR` or `~/.raven/audit`. Records include the verified actor, kubeconfig context, cluster host, target, operation, dry-run flag, normalized before/after state, diff, result, and rollback arguments. Tokens and secret-shaped values are never included.

The audit library creates the directory with owner-only permissions and monthly `0600` files where the platform supports them. A pre-write audit failure stops the cluster operation. If the API write succeeds but the completion audit fails, the tool returns `auditIncomplete: true` with the rollback arguments and an explicit incomplete-audit state.

## Minimal Phase 1 RBAC

Do not grant cluster-admin. Bind only the following resources in each allowed namespace. Split rollout and scale into separate Roles if users should not have both.

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: raven-openshift-rollout
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    verbs: ["get", "patch"]
  - apiGroups: ["apps"]
    resources: ["replicasets"]
    verbs: ["list"]
  - apiGroups: ["apps.openshift.io"]
    resources: ["deploymentconfigs"]
    verbs: ["get", "patch"]
  - apiGroups: ["apps.openshift.io"]
    resources: ["deploymentconfigs/instantiate"]
    verbs: ["create"]
  - apiGroups: [""]
    resources: ["replicationcontrollers", "events"]
    verbs: ["list"]
  - apiGroups: ["image.openshift.io"]
    resources: ["imagestreamimages"]
    verbs: ["get"]
  - apiGroups: ["image.openshift.io"]
    resources: ["imagestreamtags"]
    verbs: ["get", "patch"]
```

For the `scale` toolset, add a second Role:

```yaml
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: raven-openshift-scale
rules:
  - apiGroups: ["apps"]
    resources: ["deployments", "statefulsets"]
    verbs: ["get", "patch"]
  - apiGroups: ["apps.openshift.io"]
    resources: ["deploymentconfigs"]
    verbs: ["get", "patch"]
  - apiGroups: ["autoscaling"]
    resources: ["horizontalpodautoscalers"]
    verbs: ["list"]
```

Kubernetes must also permit `SelfSubjectReview` and `SelfSubjectAccessReview` requests for the authenticated user; Raven fails closed if actor identity or access review cannot be verified. A server-side dry run requires the same `patch`, `create`, or `update` verb as the live operation because Kubernetes admission and RBAC still run.

## Privacy and security assessment

The OpenShift platform has existing security assurance, including a platform container security standard and platform and workload STRAs. These artifacts establish the hosting baseline; they do not constitute a universal assessment of RAVEN's MCP information flow.

RAVEN introduces a new path from OpenShift pod logs, events and ConfigMap content to an AI model. Existing application assessments must therefore be reviewed for this integration, particularly:

- whether the current STRA covers the new integration and model-processing flow;
- whether the application's PIA covers personal information that may occur in pod logs, events or configuration data; and
- whether pattern-based PI scrubbing is acceptable as a risk control.

Existing artifacts can be reused as evidence according to their role:

| Artifact | Appropriate use |
|----------|-----------------|
| Platform container security standard | Platform control baseline |
| OpenShift migration STRA | Precedent for assessing a move to OpenShift |
| Workload-specific STRA | Example of a workload-level assessment, not inherited coverage |
| Application or initiative PIA | Determines whether the specific data and integration are covered |
| Platform security roadmap | Evidence of planned certification, not current assessment approval |

**Assessment status:** No single enterprise PIA or STRA provides universal coverage for RAVEN's OpenShift-to-model data flow. A RAVEN-specific universal approval has not been identified. The existing platform and workload assessments are useful evidence, but the STRA and PIA must be confirmed for each application or initiative whose pod logs, events or ConfigMap contents will be exposed.

The application or workload owner is responsible for confirming and recording that:

- the current STRA covers the MCP integration and model-processing flow;
- the applicable PIA covers personal information that may be present in the selected data; and
- pattern-based PI scrubbing is accepted as one control rather than treated as complete de-identification.

OpenShift assessment follows the same opt-in model as other Raven integrations that do not have a universal approved assessment: Raven does not encode or independently verify an external approval, so a user must not set `OPENSHIFT_ALLOWED_NAMESPACES` until the applicable workload owner has completed that confirmation. The server is listed in `.mcp.json` but refuses to start without an explicit namespace allowlist.
