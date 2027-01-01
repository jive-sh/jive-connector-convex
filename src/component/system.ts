import { Array as Arr, Effect, Match, Option, Result, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import {
  reachIncludes,
  signInExpired,
  type ConnectorSystem,
  type DeviceCodeGrant,
  type SystemError,
  type SystemFailure,
  type SystemIssueGrant,
} from "jive-abstract-connector";
import type { backendHost } from "jive-resource-provider-backend-host";
import { DEVICE_SCOPE } from "../oauth-app";
import { CONVEX_ACCOUNT_OPTION_ID, CONVEX_DEPLOYMENT_KEY_OPTION_ID, convexIdentity } from "../identity";
import { credentialFor, SERVER_RESOURCES } from "./credential";
import {
  blobOfCredential,
  credentialOfBlob,
  deploymentKeyOf,
  isDeploymentKey,
  type ConvexCredential,
  type DeploymentKeyCredential,
  type ManagedCredential,
} from "./managedCredential";
import { ManagementApi, requestFailed, type ConvexCloudDeployment, type ManagementRequestFailed } from "./managementApi/interface";
import { managementApiLayer } from "./managementApi/impl";
import { OAuthServer } from "./oauthServer/interface";
import { oauthServerLayer } from "./oauthServer/impl";
import { REFUSALS, SignInRefused, deploymentNameOf, deviceSignInOfBlob, refusedBySignInServer, teamTokenFor, type DeviceSignIn } from "./signIn";

/** Where a new managed deployment is created. */
const REGIONS = ["aws-us-east-1"];

/** A refusal the caller's log shows. */
interface Refusal {
  readonly status: "refused";
  readonly reason: string;
}
const refused = (reason: string): Refusal => ({ status: "refused", reason });
const outOfReach = (name: string): Refusal => refused(`the connection doesn't reach "${name}"`);

const systemFailure = (message: string): SystemFailure => ({ _tag: "SystemFailure", message, maybeCode: Option.none() });

/** A refused sign-in says why in the connector's declared words, by its code; any other failure in its own message. */
const failureOf = (error: ManagementRequestFailed | SignInRefused): SystemFailure =>
  Match.valueTags(error, {
    SignInRefused: ({ code }) => ({ ...systemFailure(REFUSALS[code]), maybeCode: Option.some(code) }),
    ManagementRequestFailed: ({ message }) => systemFailure(message),
  });

/** A managed server as Convex has it: the organization's own project's production deployment. */
interface ManagedServer {
  readonly status: "server";
  readonly deployment: ConvexCloudDeployment;
}

/** Why the credential doesn't cover the id; none when it does. */
function refusalOfId(credential: ManagedCredential, id: string): Option.Option<Refusal> {
  if (id === credential.ownProject) return Option.some(refused("Jive's own server's project is no organization's"));
  if (id !== credential.serverName) return Option.some(refused(`the connection is for another server than "${id}"`));
  return Option.none();
}

const deploymentResource = ({ serverName, serverUrl, hosting }: DeploymentKeyCredential) => ({ id: serverName, name: serverName, url: serverUrl, hosting });

type FoundServer =
  | {
      readonly status: "found";
      readonly resource: { readonly id: string; readonly name: string; readonly url: string; readonly hosting: "managed" | "selfHosted" };
    }
  | { readonly status: "missing" };

/**
 * Resolves a canonical server name or immutable `deploymentName` to the connected server, enforcing `reachIncludes`
 * against the server's canonical project/team name.
 */
function* locateServer(input: {
  readonly credential: ConvexCredential;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<FoundServer | Refusal, ManagementRequestFailed, ManagementApi> {
  const { credential, id, reach } = input;
  if (isDeploymentKey(credential)) {
    if (id !== credential.serverName && id !== credential.deploymentName) return { status: "missing" };
    if (!reachIncludes(reach, credential.serverName)) return outOfReach(credential.serverName);
    return { status: "found", resource: deploymentResource(credential) };
  }
  if (credential.serverName === credential.ownProject || id === credential.ownProject) return { status: "missing" };
  if (id === credential.serverName && !reachIncludes(reach, credential.serverName)) return outOfReach(credential.serverName);
  const maybeDeployment = yield* findServer(credential);
  if (Option.isNone(maybeDeployment)) return { status: "missing" };
  const deployment = maybeDeployment.value;
  if (id !== credential.serverName && id !== deployment.name) return { status: "missing" };
  if (!reachIncludes(reach, credential.serverName)) return outOfReach(credential.serverName);
  return { status: "found", resource: resourceOf(credential, deployment) };
}

/** The project's production deployments; none when there is no such project. */
function* productionDeploymentsOf(
  credential: ManagedCredential,
  slug: string,
): Effect.fn.Return<ReadonlyArray<ConvexCloudDeployment>, ManagementRequestFailed, ManagementApi> {
  const api = yield* ManagementApi;
  const maybeProject = yield* api.findProject({ token: credential.teamToken, team: credential.team, slug });
  return Option.isNone(maybeProject) ? [] : yield* api.productionDeployments({ token: credential.teamToken, project: maybeProject.value });
}

/**
 * The organization's server: the one production deployment of its project at the recorded address, or, with none
 * recorded, its only one. A project may hold several, so the order Convex lists them in decides nothing.
 */
function* findServer(credential: ManagedCredential): Effect.fn.Return<Option.Option<ConvexCloudDeployment>, ManagementRequestFailed, ManagementApi> {
  const deployments = yield* productionDeploymentsOf(credential, credential.serverName);
  const matching = deployments.filter(({ url }) => !Option.exists(credential.maybeServerUrl, (recorded) => url !== recorded));
  return matching.length === 1 ? Arr.head(matching) : Option.none();
}

/**
 * The deployment a deploy key may be made for, or why none may: the token is still of the recorded team, the project is
 * the organization's and within reach, its production deployment is the one recorded, and it isn't Jive's own server's.
 * Reads only.
 */
function* mintableServer(input: {
  readonly credential: ManagedCredential;
  readonly id: string;
  readonly reach: ReadonlyArray<string>;
}): Effect.fn.Return<ManagedServer | Refusal, ManagementRequestFailed, ManagementApi> {
  const { credential, id, reach } = input;
  const maybeRefusal = refusalOfId(credential, id);
  if (Option.isSome(maybeRefusal)) return maybeRefusal.value;
  if (!reachIncludes(reach, credential.serverName)) return outOfReach(credential.serverName);
  const api = yield* ManagementApi;
  const { teamToken: token, team } = credential;
  if ((yield* api.teamOfToken(token)) !== team) return refused(`the Convex server of ${id} is not in the team the token is of`);
  const maybeDeployment = yield* findServer(credential);
  if (Option.isNone(maybeDeployment) || !Option.contains(credential.maybeServerUrl, maybeDeployment.value.url)) {
    return refused(`the team has no project "${id}" whose production deployment is the one recorded`);
  }
  const deployment = maybeDeployment.value;
  const ownDeployments = yield* productionDeploymentsOf(credential, credential.ownProject);
  // Not found means it can't be told apart, so no key.
  if (ownDeployments.length === 0) return refused("Jive's own server's deployment could not be found, so no deployment can be told apart from it");
  if (ownDeployments.some(({ name }) => name === deployment.name)) return refused("Jive's own server's deployment is no organization's");
  return { status: "server", deployment };
}

const resourceOf = (credential: ManagedCredential, deployment: ConvexCloudDeployment) => ({
  id: credential.serverName,
  name: credential.serverName,
  url: deployment.url,
  hosting: "managed" as const,
});

/**
 * Creates the organization's project and its production deployment. A project of that slug already in the team is
 * refused, never adopted: adopting would let a deploy overwrite whatever that project runs. A failure after the project
 * exists says so, and later attempts are refused until a person removes it.
 */
function* createServer(input: {
  readonly credential: ManagedCredential;
  readonly name: string;
  readonly region: string;
  readonly reach: ReadonlyArray<string>;
}) {
  const { credential, name, region, reach } = input;
  const maybeRefusal = refusalOfId(credential, name);
  if (Option.isSome(maybeRefusal)) return maybeRefusal.value;
  if (!reachIncludes(reach, credential.serverName)) return outOfReach(credential.serverName);
  if (Option.isSome(credential.maybeServerUrl)) return refused("this connection already has a recorded production deployment");
  if (!REGIONS.includes(region)) return refused(`no server is created in the region "${region}"`);
  const api = yield* ManagementApi;
  const { teamToken: token, team } = credential;
  if ((yield* api.teamOfToken(token)) !== team) return refused("the token is of another team than the one recorded");
  if (Option.isSome(yield* api.findProject({ token, team, slug: name }))) return refused(`the team already has a project "${name}"; choose another name`);
  const project = yield* api.createProject({ token, team, slug: name });
  const deployment = yield* pipe(
    Effect.gen(() => api.createProductionDeployment({ token, project, region })),
    Effect.result,
  );
  if (Result.isFailure(deployment)) {
    return refused(`the project "${name}" was created, but its production deployment was not. A person must remove the project before the name can be used.`);
  }
  return { status: "ready" as const, resource: resourceOf(credential, deployment.success) };
}

/** Makes one job's deploy key. Only a deploy job's, and only for `deploy` on the one server the connection is for. */
function* issueDeployKey(input: {
  readonly credential: ConvexCredential;
  readonly grant: SystemIssueGrant;
  readonly job: { readonly repository: { readonly owner: string; readonly name: string }; readonly step: string };
  readonly reach: ReadonlyArray<string>;
}) {
  const { credential, grant, job, reach } = input;
  if (grant.resourceType !== "server" || grant.permission !== "deploy")
    return refused(`there is no credential for "${grant.permission}" on a ${grant.resourceType}`);
  if (job.step !== "deploy") return refused(`only a deploy job gets a deploy key; this is the ${job.step} job`);
  if (isDeploymentKey(credential)) {
    if (grant.instance !== credential.serverName) return refused("the grant does not match the connected Convex deployment");
    if (!reachIncludes(reach, credential.serverName)) return outOfReach(credential.serverName);
    return {
      status: "issued" as const,
      variables: { CONVEX_DEPLOY_KEY: credential.deployKey },
      allowScopedSecrets: ["CONVEX_DEPLOY_KEY"],
      maybeExpiresAt: Option.none<number>(),
    };
  }
  const mintable = yield* mintableServer({ credential, id: grant.instance, reach });
  if (mintable.status === "refused") return mintable;
  const api = yield* ManagementApi;
  const keyName = `jive-${job.repository.owner}-${job.repository.name}-${crypto.randomUUID()}`;
  const { deployKey, expiresAt } = yield* api.createDeployKey({ token: credential.teamToken, deployment: mintable.deployment, keyName });
  return { status: "issued" as const, variables: { CONVEX_DEPLOY_KEY: deployKey }, maybeExpiresAt: Option.some(expiresAt) };
}

/**
 * Connects by the Convex CLI's device sign-in: a team access token for the team that holds the organization's server,
 * then the same checks every later call makes: the token is a team token of that team, and the team holds the
 * organization's project whose production deployment is the server. A token that fails them is deleted.
 */
function* connectByDevice(brought: DeviceSignIn): Effect.fn.Return<ManagedCredential, SignInRefused, ManagementApi | OAuthServer> {
  const { deviceCode, serverName, serverUrl, ownProject } = brought;
  if (serverName === ownProject) return yield* Effect.fail(new SignInRefused({ code: "ownProject" }));
  const maybeDeployment = deploymentNameOf(serverUrl);
  if (Option.isNone(maybeDeployment)) return yield* Effect.fail(new SignInRefused({ code: "notACloudServer" }));
  const { team, teamToken } = yield* teamTokenFor({ deviceCode, deployment: maybeDeployment.value, serverName });
  const credential: ManagedCredential = { teamToken, team, serverName, ownProject, maybeServerUrl: Option.some(serverUrl), endable: true };
  const api = yield* ManagementApi;
  const checked = yield* Effect.result(
    Effect.gen(function* () {
      return (yield* api.teamOfToken(teamToken)) === team && Option.isSome(yield* findServer(credential));
    }),
  );
  if (Result.isSuccess(checked) && checked.success) return credential;
  yield* Effect.ignore(Effect.gen(() => api.deleteTeamAccessToken({ token: teamToken, team })));
  return yield* Effect.fail(new SignInRefused({ code: Result.isSuccess(checked) ? "notTheServersTeam" : "convexUnusable" }));
}

/** The Convex system, and the start of its device sign-in, which `defineConnector`'s system has no place for. */
export type ConvexSystem = ConnectorSystem<readonly [typeof backendHost], ConvexCredential> & {
  /** Asks Convex's sign-in server for a device code, as the Convex CLI does. */
  readonly startDevice: () => Effect.Effect<DeviceCodeGrant, SystemFailure>;
};

/**
 * The Convex system, against the Management API at the address `managementApiUrl` answers and the sign-in server at the
 * address `authUrl` answers, each when a call is made. No call follows a redirect, so a token reaches only the server
 * it was sent to.
 */
export function convexSystem(input: { readonly managementApiUrl: () => string; readonly authUrl: () => string }): ConvexSystem {
  const overHttp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    pipe(effect, Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
  /** A connection's call: Convex refusing its token is an expired sign-in. */
  const withApi = <A>(body: () => Effect.fn.Return<A, ManagementRequestFailed, ManagementApi>): Effect.Effect<A, SystemError> =>
    Effect.suspend(() =>
      pipe(
        Effect.gen(body),
        Effect.mapError((error) => (error.signInExpired ? signInExpired : failureOf(error))),
        Effect.provide(managementApiLayer(input.managementApiUrl())),
        overHttp,
      ),
    );
  const withSignIn = <A>(
    body: () => Effect.fn.Return<A, ManagementRequestFailed | SignInRefused, ManagementApi | OAuthServer>,
  ): Effect.Effect<A, SystemFailure> =>
    Effect.suspend(() =>
      pipe(
        Effect.gen(body),
        Effect.mapError(failureOf),
        Effect.provide(managementApiLayer(input.managementApiUrl())),
        Effect.provide(oauthServerLayer(input.authUrl())),
        overHttp,
      ),
    );
  return {
    system: convexIdentity.system,
    refusals: REFUSALS,
    legacyResources: SERVER_RESOURCES,
    setupSteps: [],
    credentialFor: ({ requested, maybeMethod }) => {
      const method = Option.getOrElse(maybeMethod, () => CONVEX_ACCOUNT_OPTION_ID);
      const { warning } = credentialFor({ requested, method });
      return { request: { scopes: method === CONVEX_ACCOUNT_OPTION_ID ? [DEVICE_SCOPE] : [], parameters: {} }, warning };
    },
    startDevice: () =>
      withSignIn(function* () {
        const oauth = yield* OAuthServer;
        const started = yield* pipe(
          Effect.gen(() => oauth.startDeviceAuthorization()),
          Effect.mapError(refusedBySignInServer),
        );
        const { verificationUrl, ...grant } = started;
        return { ...grant, maybeVerificationUrl: Option.some(verificationUrl) };
      }),
    // The gate turns a throw here into fixed words, so nothing of the blob gets out.
    tokenOf: (blob) => Option.getOrThrowWith(credentialOfBlob(blob), () => new Error("not a credential this connector stored")),
    secretsOf: (credential) => [isDeploymentKey(credential) ? credential.deployKey : credential.teamToken],
    exchange: ({ blob, organization, maybeMethod }) =>
      withSignIn(function* () {
        const api = yield* ManagementApi;
        if (Option.contains(maybeMethod, CONVEX_DEPLOYMENT_KEY_OPTION_ID)) {
          const maybeDeployment = deploymentKeyOf({ blob, organization });
          if (Option.isNone(maybeDeployment)) return yield* Effect.fail(new SignInRefused({ code: "invalidDeployment" }));
          const credential = maybeDeployment.value;
          const accepted = yield* pipe(
            Effect.gen(() => api.verifyDeploymentKey(credential)),
            Effect.mapError(() => new SignInRefused({ code: "deploymentUnavailable" })),
          );
          if (!accepted) return yield* Effect.fail(new SignInRefused({ code: "deploymentKeyRefused" }));
          return {
            credential: { blob: blobOfCredential(credential), maybeExpiresAt: Option.none(), refreshable: false },
            account: { id: credential.deploymentName, name: credential.serverName },
            covers: SERVER_RESOURCES,
          };
        }
        if (Option.exists(maybeMethod, (method) => method !== CONVEX_ACCOUNT_OPTION_ID)) return yield* Effect.fail(new SignInRefused({ code: "wrongMethod" }));
        const maybeBrought = deviceSignInOfBlob(blob);
        if (Option.isSome(maybeBrought)) {
          const credential = yield* connectByDevice(maybeBrought.value);
          // Read from what Convex answered, never from what was requested: a team token of the team that holds the
          // organization's server, which connectByDevice checked, serves `server`.
          return {
            credential: { blob: blobOfCredential(credential), maybeExpiresAt: Option.none(), refreshable: false },
            account: { id: String(credential.team), name: `Convex team ${credential.team}` },
            covers: SERVER_RESOURCES,
          };
        }
        // A credential the installing app wrote from its own records, kept as given once its team is checked.
        const maybeCredential = credentialOfBlob(blob);
        if (Option.isNone(maybeCredential))
          return yield* Effect.fail(requestFailed({ purpose: "connect", detail: "what was brought is not a credential of this connector" }));
        if (isDeploymentKey(maybeCredential.value)) return yield* Effect.fail(new SignInRefused({ code: "wrongMethod" }));
        const team = yield* api.teamOfToken(maybeCredential.value.teamToken);
        if (team !== maybeCredential.value.team)
          return yield* Effect.fail(requestFailed({ purpose: "connect", detail: "the token is of another team than the one recorded" }));
        return {
          credential: { blob, maybeExpiresAt: Option.none(), refreshable: false },
          account: { id: String(team), name: `Convex team ${team}` },
          covers: SERVER_RESOURCES,
        };
      }),
    // A team token the connection's own sign-in made is deleted at Convex. One an installing app wrote from its own
    // records may be sealed in its other connections too, so ending one connection ends none of it.
    end: ({ token: credential }) =>
      !isDeploymentKey(credential) && credential.endable
        ? withSignIn(function* () {
            yield* (yield* ManagementApi).deleteTeamAccessToken({ token: credential.teamToken, team: credential.team });
          })
        : Effect.void,
    refresh: ({ blob }) =>
      Effect.fail(
        systemFailure(
          Option.exists(credentialOfBlob(blob), isDeploymentKey)
            ? "a Convex deployment key doesn't expire, so there is nothing to refresh"
            : "a Convex team token doesn't expire, so there is nothing to refresh",
        ),
      ),
    issue: ({ token: credential, grant, job, reach }) => withApi(() => issueDeployKey({ credential, grant, job, reach })),
    resources: {
      server: {
        create: ({ token: credential, spec, reach }) =>
          withApi(function* () {
            if (isDeploymentKey(credential))
              return refused("a deployment-key connection manages only its own server; connect a Convex account to create new projects");
            if (spec.hosting.kind === "selfHosted") return refused("a self-hosted server is the person's own, so it is not created here");
            return yield* createServer({ credential, name: spec.name, region: spec.hosting.region, reach });
          }),
        get: ({ token: credential, id, reach }) =>
          pipe(
            withApi(() => locateServer({ credential, id, reach })),
            Effect.flatMap((located) => (located.status === "refused" ? Effect.fail(systemFailure(located.reason)) : Effect.succeed(located))),
          ),
        list: ({ token: credential, reach }) =>
          withApi(function* () {
            if (!reachIncludes(reach, credential.serverName)) return [];
            if (isDeploymentKey(credential)) return [deploymentResource(credential)];
            if (credential.serverName === credential.ownProject) return [];
            const maybeDeployment = yield* findServer(credential);
            return Option.toArray(Option.map(maybeDeployment, (deployment) => resourceOf(credential, deployment)));
          }),
        update: ({ token: credential, id, reach }) =>
          withApi(function* () {
            const located = yield* locateServer({ credential, id, reach });
            if (located.status !== "found") return located;
            return refused("a server has nothing to change");
          }),
        remove: ({ token: credential, id, reach }) =>
          withApi(function* () {
            const located = yield* locateServer({ credential, id, reach });
            if (located.status !== "found") return located;
            return {
              status: "personNeeded" as const,
              reason: `deleting the server "${located.resource.name}" deletes everything it holds, so a person does it`,
              url: "https://dashboard.convex.dev",
            };
          }),
        resolve: ({ token: credential, name, reach }) =>
          pipe(
            withApi(function* () {
              if (!reachIncludes(reach, name)) return outOfReach(name);
              if (isDeploymentKey(credential)) {
                if (name !== credential.serverName) return { status: "not_found" as const };
                return { status: "resolved" as const, immutableId: credential.deploymentName };
              }
              if (Option.isSome(refusalOfId(credential, name))) return { status: "not_found" as const };
              const maybeDeployment = yield* findServer(credential);
              if (Option.isNone(maybeDeployment)) return { status: "not_found" as const };
              return { status: "resolved" as const, immutableId: maybeDeployment.value.name };
            }),
            Effect.flatMap((answer) => (answer.status === "refused" ? Effect.fail(systemFailure(answer.reason)) : Effect.succeed(answer))),
          ),
      },
    },
  };
}
