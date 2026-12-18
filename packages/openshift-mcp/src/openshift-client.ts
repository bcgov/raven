import { ApiException, CoreV1Api, HttpMethod, KubeConfig, KubernetesObjectApi } from "@kubernetes/client-node";
import type { Configuration, KubernetesObject, ResponseContext } from "@kubernetes/client-node";
import { PatchStrategy } from "@kubernetes/client-node/dist/patch.js";

export type KubeObject = KubernetesObject & Record<string, unknown>;

export interface ListOptions {
  namespace?: string;
  labelSelector?: string;
  fieldSelector?: string;
  limit?: number;
  continueToken?: string;
}

export interface ListResult {
  items: KubeObject[];
  continueToken?: string;
}

export interface PodLogOptions {
  container?: string;
  tailLines?: number;
  sinceSeconds?: number;
  previous?: boolean;
  limitBytes?: number;
}

/**
 * Read-only view of an OpenShift cluster. Every method maps to an HTTP GET;
 * nothing here may create, patch, delete, exec or attach.
 */
export interface OpenShiftReader {
  list(apiVersion: string, kind: string, options: ListOptions): Promise<ListResult>;
  get(apiVersion: string, kind: string, name: string, namespace?: string): Promise<KubeObject>;
  podLog(namespace: string, name: string, options: PodLogOptions): Promise<string>;
  /** Whether the kind lives inside a namespace (false for cluster-scoped kinds such as Node). */
  isNamespaced(apiVersion: string, kind: string): Promise<boolean>;
}

export interface OpenShiftClusterContext {
  context: string;
  host: string;
  kubeconfigUser?: string;
}

export interface OpenShiftActor {
  username: string;
  uid?: string;
  groups?: string[];
}

export interface OpenShiftAccessReview {
  allowed: boolean;
  reason?: string;
  resource: string;
  verb: string;
}

export interface OpenShiftWriter extends OpenShiftReader {
  clusterContext(): OpenShiftClusterContext;
  actor(): Promise<OpenShiftActor>;
  access(options: {
    apiVersion: string;
    kind: string;
    namespace: string;
    verb: string;
    name?: string;
    subresource?: string;
  }): Promise<OpenShiftAccessReview>;
  patch(apiVersion: string, kind: string, name: string, namespace: string, patch: Record<string, unknown>, dryRun: boolean): Promise<KubeObject>;
  create(object: KubeObject, dryRun: boolean): Promise<KubeObject>;
  createSubresource(
    apiVersion: string,
    kind: string,
    name: string,
    namespace: string,
    subresource: string,
    body: KubeObject,
    dryRun: boolean,
  ): Promise<KubeObject>;
}

/**
 * Load the kubeconfig the same way `oc`/`kubectl` do (KUBECONFIG, then
 * ~/.kube/config, then in-cluster), optionally pinning OPENSHIFT_CONTEXT.
 */
export function loadKubeConfig(context = process.env["OPENSHIFT_CONTEXT"]): KubeConfig {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  if (context) {
    if (!kc.getContexts().some((c) => c.name === context)) {
      throw new Error(`OPENSHIFT_CONTEXT '${context}' is not defined in the kubeconfig.`);
    }
    kc.setCurrentContext(context);
  }
  if (!kc.getCurrentCluster()) {
    throw new Error("No OpenShift cluster is configured. Run `oc login` or set KUBECONFIG.");
  }
  if (kc.getCurrentCluster()?.skipTLSVerify && process.env["OPENSHIFT_ALLOW_INSECURE_TLS"] !== "true") {
    throw new Error(
      "The kubeconfig disables TLS verification (insecure-skip-tls-verify). Use the cluster CA instead, " +
        "or set OPENSHIFT_ALLOW_INSECURE_TLS=true to accept this explicitly.",
    );
  }
  return kc;
}

/**
 * Generic object API that returns responses as plain JSON. The stock
 * deserializer maps list metadata of non-built-in kinds (RouteList, BuildList,
 * ProjectList, …) to V1ObjectMeta, which drops the `continue` pagination token.
 */
class RawObjectApi extends KubernetesObjectApi {
  static create(kc: KubeConfig): RawObjectApi {
    const api = kc.makeApiClient(RawObjectApi);
    api.setDefaultNamespace(kc);
    return api;
  }

  async isNamespaced(apiVersion: string, kind: string): Promise<boolean> {
    const resource = await this.resource(apiVersion, kind);
    if (!resource) throw new Error(`Unrecognized API version and kind: ${apiVersion} ${kind}`);
    return resource.namespaced;
  }

  async resourceName(apiVersion: string, kind: string): Promise<string> {
    const resource = await this.resource(apiVersion, kind);
    if (!resource) throw new Error(`Unrecognized API version and kind: ${apiVersion} ${kind}`);
    return resource.name;
  }

  /**
   * OpenShift discovery lists subresources alongside their parent resource.
   * A subresource can repeat the parent's response kind (for example a
   * BuildConfig webhook can advertise kind "Build"). Prefer the top-level
   * resource so `get(Build)` resolves `/builds/<name>`, never
   * `/buildconfigs/webhooks/<name>`.
   */
  protected override async resource(apiVersion: string, kind: string, options?: Configuration) {
    const discovered = await super.resource(apiVersion, kind, options);
    const topLevel = this.apiVersionResourceCache[apiVersion]?.resources.find(
      (resource) => resource.kind === kind && !resource.name.includes("/"),
    );
    return topLevel ?? discovered;
  }

  async createSubresource(
    apiVersion: string,
    kind: string,
    name: string,
    namespace: string,
    subresource: string,
    body: KubeObject,
    dryRun: boolean,
  ): Promise<KubeObject> {
    const resource = await this.resource(apiVersion, kind);
    if (!resource) throw new Error(`Unrecognized API version and kind: ${apiVersion} ${kind}`);
    if (!resource.namespaced) throw new Error(`${kind} is cluster-scoped; OpenShift write subresources are namespaced only.`);
    const path =
      `${this.apiVersionPath(apiVersion)}/namespaces/${encodeURIComponent(namespace)}/` +
      `${resource.name}/${encodeURIComponent(name)}/${encodeURIComponent(subresource)}`;
    const request = this.configuration.baseServer.makeRequestContext(path, HttpMethod.POST);
    request.setHeaderParam("Accept", "application/json, */*;q=0.8");
    request.setHeaderParam("Content-Type", "application/json");
    if (dryRun) request.setQueryParam("dryRun", "All");
    request.setBody(JSON.stringify(body));
    return this.requestPromise<KubeObject>(request);
  }

  protected override async processResponse<T extends KubernetesObject>(response: ResponseContext): Promise<T> {
    if (response.httpStatusCode >= 200 && response.httpStatusCode <= 299) {
      return JSON.parse(await response.body.text()) as T;
    }
    throw new ApiException(response.httpStatusCode, "Unsuccessful HTTP Request", await response.getBodyAsAny(), response.headers);
  }
}

export class KubeOpenShiftReader implements OpenShiftReader {
  protected readonly objects: RawObjectApi;
  protected readonly core: CoreV1Api;
  protected readonly kubeconfig: KubeConfig;

  constructor(kc: KubeConfig = loadKubeConfig()) {
    this.kubeconfig = kc;
    this.objects = RawObjectApi.create(kc);
    this.core = kc.makeApiClient(CoreV1Api);
  }

  async list(apiVersion: string, kind: string, options: ListOptions): Promise<ListResult> {
    const result = await this.objects.list<KubeObject>(
      apiVersion,
      kind,
      options.namespace,
      undefined,
      undefined,
      undefined,
      options.fieldSelector,
      options.labelSelector,
      options.limit,
      options.continueToken,
    );
    const metadata = result.metadata as { continue?: string } | undefined;
    return { items: result.items ?? [], continueToken: metadata?.continue || undefined };
  }

  isNamespaced(apiVersion: string, kind: string): Promise<boolean> {
    return this.objects.isNamespaced(apiVersion, kind);
  }

  async get(apiVersion: string, kind: string, name: string, namespace?: string): Promise<KubeObject> {
    return this.objects.read<KubeObject>({
      apiVersion,
      kind,
      metadata: namespace ? { name, namespace } : { name },
    });
  }

  async podLog(namespace: string, name: string, options: PodLogOptions): Promise<string> {
    return this.core.readNamespacedPodLog({ namespace, name, ...options });
  }
}

export class KubeOpenShiftWriter extends KubeOpenShiftReader implements OpenShiftWriter {
  private readonly reloadKubeconfig: boolean;

  constructor(kc?: KubeConfig) {
    const effective = kc ?? loadKubeConfig();
    super(effective);
    this.reloadKubeconfig = kc === undefined;
  }

  clusterContext(): OpenShiftClusterContext {
    const cluster = this.kubeconfig.getCurrentCluster();
    const context = this.kubeconfig.getCurrentContext();
    if (!cluster || !context) throw new Error("The active kubeconfig has no current cluster or context.");
    const result = {
      context,
      host: cluster.server,
      kubeconfigUser: this.kubeconfig.getCurrentUser()?.name,
    };
    if (this.reloadKubeconfig) {
      const active = loadKubeConfig();
      const activeCluster = active.getCurrentCluster();
      const activeContext = active.getCurrentContext();
      const activeUser = active.getCurrentUser()?.name;
      if (
        !activeCluster ||
        activeContext !== context ||
        activeCluster.server !== cluster.server ||
        activeUser !== result.kubeconfigUser
      ) {
        throw new Error(
          "The active kubeconfig context changed after the OpenShift writer was created. " +
            "Restart the MCP server and run a new dry run.",
        );
      }
    }
    return result;
  }

  async actor(): Promise<OpenShiftActor> {
    let reviewError: unknown;
    try {
      const review = await this.objects.create<KubeObject>({
        apiVersion: "authentication.k8s.io/v1",
        kind: "SelfSubjectReview",
        spec: {},
      });
      const userInfo = (review["status"] as { userInfo?: OpenShiftActor } | undefined)?.userInfo;
      if (userInfo?.username) return userInfo;
      reviewError = new Error("SelfSubjectReview returned no verified username.");
    } catch (error) {
      reviewError = error;
    }
    try {
      const user = await this.get("user.openshift.io/v1", "User", "~");
      const username = user.metadata?.name;
      if (username) return { username };
    } catch (error) {
      // Rethrow an expired login unwrapped so the server can reload the kubeconfig after `oc login`.
      if (error instanceof ApiException && error.code === 401) throw error;
      if (reviewError instanceof ApiException && reviewError.code === 401) throw reviewError;
      const first = reviewError instanceof Error ? reviewError.message : String(reviewError);
      const second = error instanceof Error ? error.message : String(error);
      throw new Error(`Unable to verify OpenShift actor: SelfSubjectReview failed (${first}); users/~ failed (${second}).`);
    }
    throw new Error("Unable to verify OpenShift actor: neither SelfSubjectReview nor users/~ returned a username.");
  }

  async access(options: {
    apiVersion: string;
    kind: string;
    namespace: string;
    verb: string;
    name?: string;
    subresource?: string;
  }): Promise<OpenShiftAccessReview> {
    const resource = await this.objects.resourceName(options.apiVersion, options.kind);
    const group = options.apiVersion.includes("/") ? options.apiVersion.split("/")[0] : "";
    const review = await this.objects.create<KubeObject>({
      apiVersion: "authorization.k8s.io/v1",
      kind: "SelfSubjectAccessReview",
      spec: {
        resourceAttributes: {
          group,
          resource,
          subresource: options.subresource,
          namespace: options.namespace,
          verb: options.verb,
          name: options.name,
        },
      },
    });
    const status = review["status"] as { allowed?: boolean; reason?: string } | undefined;
    return {
      allowed: status?.allowed === true,
      reason: status?.reason,
      resource: `${options.subresource ? `${resource}/` : ""}${options.subresource ?? resource}`,
      verb: options.verb,
    };
  }

  patch(
    apiVersion: string,
    kind: string,
    name: string,
    namespace: string,
    patch: Record<string, unknown>,
    dryRun: boolean,
  ): Promise<KubeObject> {
    return this.objects.patch<KubeObject>(
      {
        ...patch,
        apiVersion,
        kind,
        metadata: { ...(patch["metadata"] as object | undefined), name, namespace },
      },
      undefined,
      dryRun ? "All" : undefined,
      "raven-openshift",
      // Any `force` value, even false, is rejected by the API server for non-apply patches.
      undefined,
      PatchStrategy.MergePatch,
    );
  }

  create(object: KubeObject, dryRun: boolean): Promise<KubeObject> {
    return this.objects.create<KubeObject>(object, undefined, dryRun ? "All" : undefined, "raven-openshift");
  }

  createSubresource(
    apiVersion: string,
    kind: string,
    name: string,
    namespace: string,
    subresource: string,
    body: KubeObject,
    dryRun: boolean,
  ): Promise<KubeObject> {
    return this.objects.createSubresource(apiVersion, kind, name, namespace, subresource, body, dryRun);
  }
}
