import { Effect, Option, Result, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import type { ConnectorSystem, SystemFailure } from "jive-abstract-connector";
import type { backendHost } from "jive-abstract-resource-provider-backend-host";
import { credentialFor, SERVER_RESOURCES, teamOAuthScopes } from "./credential";
import { blobOfCredential, credentialOfBlob, type ManagedCredential } from "./managedCredential";
import { ManagementApi, ManagementRequestFailed, type ConvexCloudDeployment } from "./managementApi/interface";
import { managementApiLayer } from "./managementApi/impl";
import { exchangeOAuth, oauthCallback } from "./oauth";

/** Where a new managed deployment is created. */
const REGIONS = ["aws-us-east-1"];

/** A refusal the caller's log shows. */
interface Refusal {
  readonly status: "refused";
  readonly reason: string;
}
const refused = (reason: string): Refusal => ({ status: "refused", reason });

const systemFailure = (message: string): SystemFailure => ({ _tag: "SystemFailure", message });

/** A managed server as Convex has it: the organization's own project's production deployment. */
interface ManagedServer {
  readonly status: "server";
  readonly deployment: ConvexCloudDeployment;
}

/** Why the credential doesn't cover the id; none when it does. */
function refusalOfId(credential: ManagedCredential, id: string): Option.Option<Refusal> {
  if (id === credential.ownProject) return Option.some(refused("this server's own project is no organization's"));
  if (id !== credential.serverName) return Option.some(refused(`the connection is for another server than "${id}"`));
  return Option.none();
}

/** Whether any pin allows this deployment, by the name Convex gave it and never gives another. */
const matchesDeploymentPins = (deployment: ConvexCloudDeployment, immutableIds: ReadonlyArray<string> | null): boolean =>
  immutableIds === null || immutableIds.includes(deployment.name);

/** The project's production deployments; none when there is no such project. */
function* productionDeploymentsOf(credential: ManagedCredential, slug: string): Effect.fn.Return<ReadonlyArray<ConvexCloudDeployment>, ManagementRequestFailed, ManagementApi> {
  const api = yield* ManagementApi;
  const project = yield* api.findProject({ token: credential.teamToken, team: credential.team, slug });
  return Option.isNone(project) ? [] : yield* api.productionDeployments({ token: credential.teamToken, project: project.value });
}

/**
 * The organization's server: the one production deployment of its project at the recorded address, or, with none
 * recorded, its only one. A project may hold several, so the order Convex lists them in decides nothing.
 */
function* findServer(credential: ManagedCredential): Effect.fn.Return<Option.Option<ConvexCloudDeployment>, ManagementRequestFailed, ManagementApi> {
  const deployments = yield* productionDeploymentsOf(credential, credential.serverName);
  const matching = deployments.filter(({ url }) => Option.isNone(credential.maybeServerUrl) || url === credential.maybeServerUrl.value);
  return matching.length === 1 ? Option.some(matching[0]!) : Option.none();
}

/**
 * The deployment a deploy key may be made for, or why none may: the token is still of the recorded team, the project is
 * the organization's, its production deployment is the one recorded and the one the grant pins, and it isn't the
 * installing app's own. Reads only.
 */
function* mintableServer(input: {
  readonly credential: ManagedCredential;
  readonly id: string;
  readonly immutableIds: ReadonlyArray<string> | null;
}): Effect.fn.Return<ManagedServer | Refusal, ManagementRequestFailed, ManagementApi> {
  const { credential, id, immutableIds } = input;
  const refusal = refusalOfId(credential, id);
  if (Option.isSome(refusal)) return refusal.value;
  const api = yield* ManagementApi;
  const { teamToken: token, team } = credential;
  if ((yield* api.teamOfToken(token)) !== team) return refused(`the Convex server of ${id} is not in the team the token is of`);
  const deployment = yield* findServer(credential);
  if (Option.isNone(credential.maybeServerUrl) || Option.isNone(deployment) || deployment.value.url !== credential.maybeServerUrl.value) {
    return refused(`the team has no project "${id}" whose production deployment is the one recorded`);
  }
  if (!matchesDeploymentPins(deployment.value, immutableIds)) return refused(`the production deployment of "${id}" is not the one the grant names`);
  const ownDeployments = yield* productionDeploymentsOf(credential, credential.ownProject);
  // Not found means it can't be told apart, so no key.
  if (ownDeployments.length === 0) return refused("this server's own deployment could not be found, so no deployment can be told apart from it");
  if (ownDeployments.some(({ name }) => name === deployment.value.name)) return refused("this server's own deployment is no organization's");
  return { status: "server", deployment: deployment.value };
}

const resourceOf = (credential: ManagedCredential, deployment: ConvexCloudDeployment) => ({
  id: credential.serverName, name: credential.serverName, url: deployment.url, hosting: "managed" as const,
});

/**
 * Creates the organization's project and its production deployment. A project of that slug already in the team is
 * refused, never adopted: adopting would let a deploy overwrite whatever that project runs. A failure after the project
 * exists says so, and later attempts are refused until a person removes it.
 */
function* createServer(input: { readonly credential: ManagedCredential; readonly name: string; readonly region: string }) {
  const { credential, name, region } = input;
  const refusal = refusalOfId(credential, name);
  if (Option.isSome(refusal)) return refusal.value;
  if (Option.isSome(credential.maybeServerUrl)) return refused("this connection already has a recorded production deployment");
  if (!REGIONS.includes(region)) return refused(`no server is created in the region "${region}"`);
  const api = yield* ManagementApi;
  const { teamToken: token, team } = credential;
  if ((yield* api.teamOfToken(token)) !== team) return refused("the token is of another team than the one recorded");
  if (Option.isSome(yield* api.findProject({ token, team, slug: name }))) return refused(`the team already has a project "${name}"; choose another name`);
  const project = yield* api.createProject({ token, team, slug: name });
  const deployment = yield* pipe(Effect.gen(() => api.createProductionDeployment({ token, project, region })), Effect.result);
  if (Result.isFailure(deployment)) {
    return refused(`the project "${name}" was created, but its production deployment was not. A person must remove the project before the name can be used.`);
  }
  return { status: "ready" as const, resource: resourceOf(credential, deployment.success) };
}

/** Makes one job's deploy key. Only a deploy job's, and only for `deploy` on the one server the connection is for. */
function* issueDeployKey(input: {
  readonly credential: ManagedCredential;
  readonly grant: { readonly resourceType: string; readonly instance: string; readonly permission: string };
  readonly job: { readonly repository: { readonly owner: string; readonly name: string }; readonly step: string };
  readonly immutableIds: ReadonlyArray<string> | null;
}) {
  const { credential, grant, job, immutableIds } = input;
  if (grant.resourceType !== "server" || grant.permission !== "deploy") return refused(`there is no credential for "${grant.permission}" on a ${grant.resourceType}`);
  if (job.step !== "deploy") return refused(`only a deploy job gets a deploy key; this is the ${job.step} job`);
  const mintable = yield* mintableServer({ credential, id: grant.instance, immutableIds });
  if (mintable.status === "refused") return mintable;
  const api = yield* ManagementApi;
  const keyName = `jive-${job.repository.owner}-${job.repository.name}-${crypto.randomUUID()}`;
  const { deployKey, expiresAt } = yield* api.createDeployKey({ token: credential.teamToken, deployment: mintable.deployment, keyName });
  return { status: "issued" as const, variables: { CONVEX_DEPLOY_KEY: deployKey }, expiresAt };
}

/** The Convex system, against the Management API at the address `managementApiUrl` answers when a call is made. */
export function convexSystem(input: { readonly managementApiUrl: () => string }): ConnectorSystem<readonly [typeof backendHost], ManagedCredential> {
  const withApi = <A>(body: () => Effect.fn.Return<A, ManagementRequestFailed, ManagementApi>): Effect.Effect<A, SystemFailure> => Effect.suspend(() => pipe(
    Effect.gen(body),
    Effect.mapError(({ message }) => systemFailure(message)),
    Effect.provide(managementApiLayer(input.managementApiUrl())),
    Effect.provide(FetchHttpClient.layer),
  ));
  return {
    system: "convex",
    refusals: {},
    legacyResources: SERVER_RESOURCES,
    credentialFor: (input) => ({
      request: { scopes: [...teamOAuthScopes], parameters: {} },
      warning: credentialFor(input).warning,
    }),
    // The gate turns a throw here into fixed words, so nothing of the blob gets out.
    tokenOf: (blob) => Option.getOrThrowWith(credentialOfBlob(blob), () => new Error("not a credential this connector stored")),
    secretsOf: ({ teamToken }) => [teamToken],
    exchange: ({ blob }) => withApi(function* () {
      const api = yield* ManagementApi;
      const callback = oauthCallback(blob);
      if (Option.isSome(callback)) {
        const { serverName, serverUrl, ownProject } = callback.value;
        const accessToken = yield* exchangeOAuth(callback.value);
        const team = yield* api.teamOfToken(accessToken);
        const credential = { teamToken: accessToken, team, serverName, ownProject, maybeServerUrl: Option.some(serverUrl) };
        if (Option.isNone(yield* findServer(credential))) {
          return yield* Effect.fail(new ManagementRequestFailed({ purpose: "connect", detail: "the granted team does not contain the organization's recorded production deployment" }));
        }
        return { credential: { blob: blobOfCredential(credential), expiresAt: null, refreshable: false }, account: { id: String(team), name: `Convex team ${team}` }, covers: SERVER_RESOURCES };
      }
      const credential = credentialOfBlob(blob);
      if (Option.isNone(credential)) return yield* Effect.fail(new ManagementRequestFailed({ purpose: "connect", detail: "what was brought is not a credential of this connector" }));
      const team = yield* api.teamOfToken(credential.value.teamToken);
      if (team !== credential.value.team) return yield* Effect.fail(new ManagementRequestFailed({ purpose: "connect", detail: "the token is of another team than the one recorded" }));
      return { credential: { blob, expiresAt: null, refreshable: false }, account: { id: String(team), name: `Convex team ${team}` }, covers: SERVER_RESOURCES };
    }),
    // The team token is the installing app's, sealed in every organization's connection, so ending one's ends none.
    end: () => Effect.void,
    refresh: () => Effect.fail(systemFailure("a Convex team token doesn't expire, so there is nothing to refresh")),
    issue: ({ token: credential, grant, job, immutableIds }) => withApi(() => issueDeployKey({ credential, grant, job, immutableIds })),
    resources: {
      server: {
        create: ({ token: credential, spec, immutableIds }) => withApi(function* () {
          if (immutableIds !== null) return refused("the grant names a server that exists, so none is created in its place");
          if (spec.hosting.kind === "selfHosted") return refused("a self-hosted server is the person's own, so it is not created here");
          return yield* createServer({ credential, name: spec.name, region: spec.hosting.region });
        }),
        get: ({ token: credential, id, immutableIds }) => withApi(function* () {
          if (Option.isSome(refusalOfId(credential, id))) return { status: "missing" as const };
          const deployment = yield* findServer(credential);
          if (Option.isNone(deployment) || !matchesDeploymentPins(deployment.value, immutableIds)) return { status: "missing" as const };
          return { status: "found" as const, resource: resourceOf(credential, deployment.value) };
        }),
        list: ({ token: credential }) => withApi(function* () {
          if (credential.serverName === credential.ownProject) return [];
          const deployment = yield* findServer(credential);
          return Option.isNone(deployment) ? [] : [resourceOf(credential, deployment.value)];
        }),
        update: () => Effect.succeed(refused("a server has nothing to change")),
        remove: ({ id }) => Effect.succeed({ status: "personNeeded" as const, reason: `deleting the server "${id}" deletes everything it holds, so a person does it`, url: "https://dashboard.convex.dev" }),
      },
    },
  };
}
