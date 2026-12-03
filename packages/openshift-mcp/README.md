# @nrs/openshift-mcp

Read-only MCP server for OpenShift. It lets an assistant inspect projects, pods, logs, events and workload objects, and map a Sysdig image digest to the pods and Deployments running it.

## Authentication

The server reuses the kubeconfig written by `oc login` (`~/.kube/config` or `KUBECONFIG`). No token is stored in `~/.raven/.env`.

| Variable | Purpose |
|----------|---------|
| `KUBECONFIG` | kubeconfig path(s); default `~/.kube/config` |
| `OPENSHIFT_CONTEXT` | kubeconfig context to use instead of the current one |
| `OPENSHIFT_ALLOWED_NAMESPACES` | **Required.** Comma-separated projects the tools may read; any other namespace, and cluster-scoped kinds, are refused. The server exits at startup when it is missing or lists no projects |
| `OPENSHIFT_ALLOW_INSECURE_TLS` | `true` accepts a kubeconfig with `insecure-skip-tls-verify` (refused by default) |

## Tools

All tools are annotated `readOnlyHint: true` and issue only HTTP GET requests.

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

## Safety controls

- No create, update, patch, delete, exec, port-forward or scale tools exist.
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
