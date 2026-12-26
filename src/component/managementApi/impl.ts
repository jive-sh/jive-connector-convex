import { Clock, Effect, Layer, Option, Schema, flow, pipe } from "effect";
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";
import { PERSONAL_ACCESS_TOKEN_PATHS } from "../../oauth-app";
import { ManagementApi, ManagementRequestFailed, requestFailed, type ConvexCloudDeployment, type ConvexProject, type IManagementApi } from "./interface";

export const CONVEX_MANAGEMENT_API_URL = "https://api.convex.dev/v1";

/** How long a minted deploy key lives: long enough for the deploy job that asked to push, then it ends on its own. */
export const DEPLOY_KEY_LIFETIME_MS = 60 * 60 * 1000;

/** What a minted deploy key may do: push code, and run functions after the push, internal ones included. */
const DEPLOY_KEY_ACTIONS = [
  "deployment:deploy",
  "deployment:functions:runInternalQueries",
  "deployment:functions:runInternalMutations",
  "deployment:functions:runInternalActions",
] as const;

const Project = Schema.Struct({ id: Schema.Number, slug: Schema.String });
const Deployment = Schema.Struct({ name: Schema.String, deploymentType: Schema.String, deploymentUrl: Schema.String, kind: Schema.Literal("cloud") });
/** Convex lists a person's local deployments beside the cloud ones, with no address; nothing here is one. */
const ListedDeployment = Schema.Union([Deployment, Schema.Struct({ kind: Schema.Literal("local") })]);
const TeamTokenDetails = Schema.Struct({ type: Schema.Literal("teamToken"), teamId: Schema.Number });
const DeployKey = Schema.Struct({ deployKey: Schema.String });
/** What `create_personal_access_token` and `create_access_token` answer: the new token. */
const NewAccessToken = Schema.Struct({ accessToken: Schema.NonEmptyString });

/** The failure of an answer Convex refused a call with, by its status. */
const refusedWith = ({ purpose, status }: { readonly purpose: string; readonly status: number }): ManagementRequestFailed =>
  new ManagementRequestFailed({ purpose, detail: `it answered HTTP ${status}`, signInExpired: status === 401 });

/** The status of what isn't there. */
const NOT_FOUND = [404];

interface Request {
  readonly token: string;
  readonly purpose: string;
  readonly request: HttpClientRequest.HttpClientRequest;
}

class ManagementApiImpl implements IManagementApi {
  constructor(
    private readonly url: string,
    private readonly client: HttpClient.HttpClient,
  ) {}

  /** Sends the request with `token`. A failure names the call, never the request: it holds the token. */
  private *execute(input: Request): Effect.fn.Return<HttpClientResponse.HttpClientResponse, ManagementRequestFailed> {
    return yield* pipe(
      this.client.execute(pipe(input.request, HttpClientRequest.bearerToken(input.token))),
      Effect.mapError(() => requestFailed({ purpose: input.purpose, detail: "it could not be reached" })),
    );
  }

  /** The answer's JSON in `schema`'s shape, or none for a status in `absentWhen`. Every other failure names the call, never the reply. */
  private *ask<A>(
    input: Request & { readonly schema: Schema.Codec<A, unknown>; readonly absentWhen: ReadonlyArray<number> },
  ): Effect.fn.Return<Option.Option<A>, ManagementRequestFailed> {
    const failed = (detail: string) => requestFailed({ purpose: input.purpose, detail });
    const response = yield* this.execute(input);
    if (input.absentWhen.includes(response.status)) return Option.none();
    if (response.status < 200 || response.status >= 300) return yield* Effect.fail(refusedWith({ purpose: input.purpose, status: response.status }));
    return Option.some(
      yield* pipe(
        response.json,
        Effect.mapError(() => failed("its answer is not JSON")),
        Effect.flatMap(
          flow(
            Schema.decodeUnknownEffect(input.schema),
            Effect.mapError(() => failed("its answer is not in the shape Jive reads")),
          ),
        ),
      ),
    );
  }

  private *required<A>(input: Request & { readonly schema: Schema.Codec<A, unknown> }): Effect.fn.Return<A, ManagementRequestFailed> {
    const maybeAnswer = yield* this.ask({ ...input, absentWhen: NOT_FOUND });
    if (Option.isNone(maybeAnswer)) return yield* Effect.fail(requestFailed({ purpose: input.purpose, detail: "it answered HTTP 404" }));
    return maybeAnswer.value;
  }

  /** A request whose answer has no body Jive reads: done on a 2xx status, or on one of `alsoDone`. */
  private *send(input: Request & { readonly alsoDone: ReadonlyArray<number> }): Effect.fn.Return<void, ManagementRequestFailed> {
    const response = yield* this.execute(input);
    if ((response.status >= 200 && response.status < 300) || input.alsoDone.includes(response.status)) return;
    return yield* Effect.fail(refusedWith({ purpose: input.purpose, status: response.status }));
  }

  private get(path: string) {
    return HttpClientRequest.get(`${this.url}${path}`);
  }

  private post(path: string, body: unknown) {
    return pipe(HttpClientRequest.post(`${this.url}${path}`), HttpClientRequest.bodyJsonUnsafe(body));
  }

  *teamOfToken(token: string) {
    const details = yield* this.required({
      token,
      purpose: "read which team the token belongs to",
      request: this.get("/token_details"),
      schema: TeamTokenDetails,
    });
    return details.teamId;
  }

  *findProject({ token, team, slug }: { readonly token: string; readonly team: number; readonly slug: string }) {
    const request = this.get(`/teams/${team}/projects/${encodeURIComponent(slug)}`);
    return yield* this.ask<ConvexProject>({ token, purpose: `look up project "${slug}"`, request, schema: Project, absentWhen: NOT_FOUND });
  }

  *createProject({ token, team, slug }: { readonly token: string; readonly team: number; readonly slug: string }) {
    const purpose = `create project "${slug}"`;
    const project = yield* this.required<ConvexProject>({
      token,
      purpose,
      request: this.post(`/teams/${team}/create_project`, { projectName: slug }),
      schema: Project,
    });
    if (project.slug !== slug) return yield* Effect.fail(requestFailed({ purpose, detail: `it was given another slug, and has the id ${project.id}` }));
    return project;
  }

  *productionDeployments({ token, project }: { readonly token: string; readonly project: ConvexProject }) {
    const purpose = `list the deployments of project "${project.slug}"`;
    const deployments = yield* this.required({
      token,
      purpose,
      request: this.get(`/projects/${project.id}/list_deployments`),
      schema: Schema.Array(ListedDeployment),
    });
    return deployments.flatMap((deployment): ReadonlyArray<ConvexCloudDeployment> =>
      deployment.kind === "cloud" && deployment.deploymentType === "prod" ? [{ name: deployment.name, url: deployment.deploymentUrl }] : [],
    );
  }

  *createProductionDeployment({ token, project, region }: { readonly token: string; readonly project: ConvexProject; readonly region: string }) {
    const purpose = `create a production deployment in project "${project.slug}"`;
    const request = this.post(`/projects/${project.id}/create_deployment`, { type: "prod", reference: "production", region });
    const created = yield* this.required({ token, purpose, request, schema: Deployment });
    return { name: created.name, url: created.deploymentUrl };
  }

  *createDeployKey({ token, deployment, keyName }: { readonly token: string; readonly deployment: ConvexCloudDeployment; readonly keyName: string }) {
    const purpose = `create a deploy key for ${deployment.name}`;
    const expiresAt = (yield* Clock.currentTimeMillis) + DEPLOY_KEY_LIFETIME_MS;
    const request = this.post(`/deployments/${encodeURIComponent(deployment.name)}/create_deploy_key`, {
      name: keyName,
      expiresAt,
      allowedActions: DEPLOY_KEY_ACTIONS,
    });
    const { deployKey } = yield* this.required({ token, purpose, request, schema: DeployKey });
    return { deployKey, expiresAt };
  }

  *createPersonalAccessToken({ token, name, expiresAt }: { readonly token: string; readonly name: string; readonly expiresAt: number }) {
    const request = this.post(PERSONAL_ACCESS_TOKEN_PATHS.create, { name, expiresAt });
    const { accessToken } = yield* this.required({ token, purpose: "exchange the sign-in for a personal access token", request, schema: NewAccessToken });
    return accessToken;
  }

  *deletePersonalAccessToken({ token }: { readonly token: string }) {
    // Convex takes the token itself as its `id`, as the CLI deletes one.
    const request = this.post(PERSONAL_ACCESS_TOKEN_PATHS.delete, { id: token });
    yield* this.send({ token, purpose: "delete the sign-in's personal access token", request, alsoDone: [] });
  }

  *teamOfDeployment({ token, deployment }: { readonly token: string; readonly deployment: string }) {
    // A deployment the account can't see may be answered as forbidden or as not found; either way no team holds it for this account.
    const maybeFound = yield* this.ask({
      token,
      purpose: `look up deployment ${deployment}`,
      request: this.get(`/deployments/${encodeURIComponent(deployment)}`),
      schema: Schema.Struct({ projectId: Schema.Number }),
      absentWhen: [403, 404],
    });
    if (Option.isNone(maybeFound)) return Option.none();
    const { projectId } = maybeFound.value;
    const project = yield* this.required({
      token,
      purpose: `look up project ${projectId}`,
      request: this.get(`/projects/${projectId}`),
      schema: Schema.Struct({ teamId: Schema.Number }),
    });
    return Option.some(project.teamId);
  }

  *createTeamAccessToken({ token, team, name }: { readonly token: string; readonly team: number; readonly name: string }) {
    // No `expiresAt`: Convex makes the token with no expiry.
    const request = this.post(`/teams/${team}/create_access_token`, { name });
    const { accessToken } = yield* this.required({ token, purpose: `create an access token for team ${team}`, request, schema: NewAccessToken });
    return accessToken;
  }

  *deleteTeamAccessToken({ token, team }: { readonly token: string; readonly team: number }) {
    // 401: Convex no longer takes the token, so it is ended already; 404: Convex has no such token.
    const request = this.post(`/teams/${team}/delete_access_token`, { id: token });
    yield* this.send({ token, purpose: `delete an access token of team ${team}`, request, alsoDone: [401, 404] });
  }
}

/** The Management API at `url`: Convex's own, or a test's fake. */
export const managementApiLayer = (url: string) =>
  Layer.effect(
    ManagementApi,
    Effect.gen(function* () {
      return new ManagementApiImpl(url, yield* HttpClient.HttpClient);
    }),
  );
