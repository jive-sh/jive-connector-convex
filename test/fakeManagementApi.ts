/**
 * Convex's Management API and its sign-in server as these tests serve them, on this machine only: nothing here reaches
 * Convex. The sign-in server's discovery document is the one https://auth.convex.dev answered on 2026-12-10, with this
 * server's address in place of Convex's. Its device-grant answers are RFC 8628's, as the openid-client 5.7.1 the Convex
 * CLI bundles reads them. The Management API's answers have the fields Convex's spec gives them
 * (https://api.convex.dev/v1/openapi.json, read on 2026-12-10). None was recorded from a live sign-in.
 */
import { Array as Arr, Option, Schema, Struct, flow, pipe } from "effect";

export const TEAM = 4242;
/** Another team the account that signs in is in, which holds no organization's server of these tests. */
export const OTHER_TEAM = 777;
/** The team token an installing app writes from its own records. */
export const TOKEN = "convex-team-test-token";
/** What the fake's failures say, which no answer of the connector's may repeat. */
export const LEAK = "internal detail of Convex's";
/** The Convex CLI's client. */
export const CLIENT_ID = "HFtA247jp9iNs08NTLIB7JsNPMmRIyfi";
export const DEVICE_CODE = "cvx-device-code-0123456789abcdef0123456789";
export const USER_CODE = "ABCD-EFGH";
/** Where Convex's answer sends the person: Convex's own sign-in server, as the CLI's login prints it. */
export const VERIFICATION_URL = "https://auth.convex.dev/activate";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

interface Project {
  readonly id: number;
  readonly slug: string;
  readonly team: number;
}
export interface Deployment {
  readonly projectId: number;
  readonly name: string;
  readonly deploymentType: string;
  /** None for a person's local deployment, which Convex lists with no address. */
  readonly maybeDeploymentUrl: Option.Option<string>;
  readonly kind: string;
}
interface MintedKey {
  readonly deployment: string;
  readonly name: string;
  readonly expiresAt: number;
  readonly allowedActions: ReadonlyArray<string>;
}
/** A token Convex issued: the device's access token, a personal access token, or a team access token. */
export interface IssuedToken {
  readonly secret: string;
  readonly kind: "device" | "personal" | "team";
  readonly name: string;
  /** A team token's team. */
  readonly maybeTeam: Option.Option<number>;
  readonly maybeExpiresAt: Option.Option<number>;
}
export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly body: string;
  readonly maybeAuthorization: Option.Option<string>;
}

interface Cloud {
  projects: Array<Project>;
  deployments: Array<Deployment>;
  deployKeys: Array<MintedKey>;
  /** Usage readings per deployment name served at `/deployment/<name>/api/v1/get_current_usage`. */
  usageByDeployment: Map<
    string,
    { readonly seedStatus: string; readonly metrics: Readonly<Record<string, { readonly unit: string; readonly usage: { readonly current_month: number } }>> }
  >;
  /** Deployments whose `/api/v1/get_current_usage` endpoint should fail with HTTP 503. */
  failingUsageDeployments: Set<string>;
  /** Every token issued, in order, and the ones Convex still takes. */
  issued: Array<IssuedToken>;
  live: Map<string, IssuedToken>;
  /** The teams the account that signs in is in. */
  memberOf: Array<number>;
  /** What the token endpoint answers a device code, until the person approves. */
  device: "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | "approved";
  /** Approves DEVICE_CODE without a start, as if the person had already clicked: how tests connect quickly. */
  approvesEveryDeviceCode: boolean;
  /** Where the device answer sends the person. Set another to see it refused. */
  verificationUrl: string;
  /** Fields that replace the discovery document's, to see one naming another server refused. */
  discovery: Readonly<Record<string, string>>;
  /** Part of a path whose calls are answered with an error. */
  maybeFailing: Option.Option<string>;
  /** What every call made with the sign-in's token is answered with, however good the token. */
  maybeEveryCall: Option.Option<() => Response>;
  notJson: boolean;
  /** Whether `/token_details` calls every token a project token. */
  projectToken: boolean;
  /** What a call to a path that ends so is answered with, whoever sent it. */
  maybeOverride: Option.Option<{ readonly path: string; readonly answer: () => Response }>;
  /** How many Management API calls would have changed something. */
  writes: number;
  seen: Array<Seen>;
}
const emptyCloud = (): Cloud => ({
  projects: [],
  deployments: [],
  deployKeys: [],
  usageByDeployment: new Map(),
  failingUsageDeployments: new Set(),
  issued: [],
  live: new Map(),
  memberOf: [TEAM, OTHER_TEAM],
  device: "authorization_pending",
  approvesEveryDeviceCode: false,
  verificationUrl: VERIFICATION_URL,
  discovery: {},
  maybeFailing: Option.none(),
  maybeEveryCall: Option.none(),
  notJson: false,
  projectToken: false,
  maybeOverride: Option.none(),
  writes: 0,
  seen: [],
});
export const cloud: Cloud = emptyCloud();

const addServer = (slug: string, id: number, team = TEAM) => {
  cloud.projects.push({ id, slug, team });
  cloud.deployments.push({
    projectId: id,
    name: `d-${slug}`,
    deploymentType: "prod",
    maybeDeploymentUrl: Option.some(`https://d-${slug}.convex.cloud`),
    kind: "cloud",
  });
};

const issue = (kind: IssuedToken["kind"], input: Pick<IssuedToken, "name" | "maybeTeam" | "maybeExpiresAt">): IssuedToken => {
  const token: IssuedToken = { ...input, secret: `convex-${kind}-token-${cloud.issued.length + 1}`, kind };
  cloud.issued.push(token);
  cloud.live.set(token.secret, token);
  return token;
};

/** The tokens of `kind` Convex still takes. */
export const liveTokens = (kind: IssuedToken["kind"]): ReadonlyArray<IssuedToken> => [...cloud.live.values()].filter((token) => token.kind === kind);
/** The tokens of `kind` Convex issued, live or not. */
export const issuedTokens = (kind: IssuedToken["kind"]): ReadonlyArray<IssuedToken> => cloud.issued.filter((token) => token.kind === kind);
/** What no answer, row or log may hold: every token issued, and the device code. */
export const secrets = (): ReadonlyArray<string> => [TOKEN, DEVICE_CODE, ...cloud.issued.map(({ secret }) => secret)];
/** The forms of the sign-in server's calls to `path`, as Convex read them. */
export const formsTo = (path: string): ReadonlyArray<Record<string, string>> =>
  cloud.seen.filter((one) => one.path === path).map((one) => Object.fromEntries(new URLSearchParams(one.body)));

/** Jive's own server's project, as in production, two organizations' servers, and a project in another team. */
export function resetCloud(): void {
  Object.assign(cloud, emptyCloud());
  addServer("jive-server", 1);
  addServer("acme", 2);
  addServer("other", 3);
  addServer("elsewhere", 4, OTHER_TEAM);
  cloud.live.set(TOKEN, { secret: TOKEN, kind: "team", name: "the installing app's", maybeTeam: Option.some(TEAM), maybeExpiresAt: Option.none() });
}

/** https://auth.convex.dev/.well-known/openid-configuration as Convex answered it, at `address`. */
const discoveryDocument = (address: string) => ({
  issuer: address,
  authorization_endpoint: `${address}/oauth2/authorize`,
  authorization_response_iss_parameter_supported: true,
  code_challenge_methods_supported: ["S256"],
  device_authorization_endpoint: `${address}/oauth2/device_authorization`,
  grant_types_supported: ["authorization_code", "client_credentials", "refresh_token", DEVICE_GRANT, "urn:ietf:params:oauth:grant-type:token-exchange"],
  id_token_signing_alg_values_supported: ["RS256"],
  introspection_endpoint: `${address}/oauth2/introspection`,
  jwks_uri: `${address}/oauth2/jwks`,
  response_types_supported: ["code"],
  revocation_endpoint: `${address}/oauth2/revoke`,
  revocation_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
  scopes_supported: ["email", "offline_access", "openid", "profile"],
  subject_types_supported: ["public"],
  token_endpoint: `${address}/oauth2/token`,
  token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
  userinfo_endpoint: `${address}/oauth2/userinfo`,
  ...cloud.discovery,
});

/** RFC 8628 sections 3.2 and 3.5, and RFC 6749 section 5.2's errors. */
function signInServer(path: string, form: URLSearchParams): Response {
  const refuse = (error: string) => Response.json({ error }, { status: 400 });
  const has = (name: string, value: string): boolean => form.getAll(name).includes(value);
  if (!has("client_id", CLIENT_ID) || form.has("client_secret")) return refuse("invalid_client");
  if (path === "/oauth2/device_authorization") {
    if (!has("scope", "openid")) return refuse("invalid_scope");
    return Response.json({
      device_code: DEVICE_CODE,
      user_code: USER_CODE,
      verification_uri: cloud.verificationUrl,
      verification_uri_complete: `${cloud.verificationUrl}?user_code=${USER_CODE}`,
      expires_in: 900,
      interval: 5,
    });
  }
  if (path !== "/oauth2/token") return refuse("invalid_request");
  if (!has("grant_type", DEVICE_GRANT)) return refuse("unsupported_grant_type");
  if (!has("device_code", DEVICE_CODE)) return refuse("invalid_grant");
  if (!cloud.approvesEveryDeviceCode && cloud.device !== "approved") return refuse(cloud.device);
  const token = issue("device", { name: "the device's access token", maybeTeam: Option.none(), maybeExpiresAt: Option.some(Date.now() + 5 * 60 * 1000) });
  return Response.json({ access_token: token.secret, token_type: "Bearer", expires_in: 300, scope: "openid" });
}

/** Whether `token` may act on `team`: a team token of that team, or a personal token of one of its members. */
const reaches = (token: IssuedToken, team: number): boolean =>
  (token.kind === "team" && Option.contains(token.maybeTeam, team)) || (token.kind === "personal" && cloud.memberOf.includes(team));

/** An object with null fields, from its JSON. */
const wire = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
const NO_DEV_DEPLOYMENT = wire('{"devDeploymentName":null,"devDeploymentReference":null}');
const NOTHING_SET = wire(
  '{"lastDeployTime":null,"creator":null,"previewIdentifier":null,"dashboardEditConfirmation":null,"expiresAt":null,"sendLogsToClient":null}',
);
const encodeProduction = Schema.encodeSync(Schema.Struct({ prodDeploymentName: Schema.OptionFromNullOr(Schema.String) }));

const projectAnswer = (project: Project) => {
  const maybeProduction = Arr.findFirst(cloud.deployments, ({ projectId, deploymentType }) => projectId === project.id && deploymentType === "prod");
  return {
    ...NO_DEV_DEPLOYMENT,
    ...encodeProduction({ prodDeploymentName: Option.map(maybeProduction, ({ name }) => name) }),
    id: project.id,
    name: project.slug,
    slug: project.slug,
    teamId: project.team,
    teamSlug: `team-${project.team}`,
    createTime: 1_765_000_000_000,
    prodDeploymentReference: "production",
    tags: [],
  };
};

const listedDeployment = (deployment: Deployment) => ({
  ...Struct.omit(deployment, ["maybeDeploymentUrl"]),
  ...Option.match(deployment.maybeDeploymentUrl, { onNone: () => ({}), onSome: (deploymentUrl) => ({ deploymentUrl }) }),
});
const deploymentAnswer = (deployment: Deployment) => ({
  ...NOTHING_SET,
  ...listedDeployment(deployment),
  id: deployment.projectId * 100,
  createTime: 1_765_000_000_000,
  region: "aws-us-east-1",
  isDefault: true,
  reference: "production",
  class: "s16",
});

const NewToken = Schema.Struct({ name: Schema.String, expiresAt: Schema.OptionFromOptionalKey(Schema.Number) });
const EndedToken = Schema.Struct({ id: Schema.String });
const NewProject = Schema.Struct({ projectName: Schema.String });
const NewKey = Schema.Struct({ name: Schema.String, expiresAt: Schema.Number, allowedActions: Schema.Array(Schema.String) });

const twoOf = Schema.decodeUnknownSync(Schema.Tuple([Schema.String, Schema.String]));
const missing = () => Response.json({ message: LEAK }, { status: 404 });
const forbidden = () => Response.json({ message: LEAK }, { status: 403 });
/** Ends the live token of those `mayEnd` allows that `body` names, by its secret or its name. */
const endToken = (body: string, mayEnd: (token: IssuedToken) => boolean): Response => {
  const { id } = Schema.decodeSync(Schema.fromJsonString(EndedToken))(body);
  const maybeTarget = Arr.findFirst(cloud.live.values(), (one) => mayEnd(one) && (one.secret === id || one.name === id));
  if (Option.isNone(maybeTarget)) return missing();
  cloud.live.delete(maybeTarget.value.secret);
  return new Response("", { status: 200 });
};

async function managementApi(request: Request, path: string, body: string): Promise<Response> {
  const maybeToken = pipe(
    Option.fromNullOr(request.headers.get("authorization")),
    Option.flatMap((authorization) => Option.fromUndefinedOr(cloud.live.get(authorization.replace(/^Bearer /, "")))),
    Option.filter(({ maybeExpiresAt }) => !Option.exists(maybeExpiresAt, (expiresAt) => expiresAt <= Date.now())),
  );
  if (Option.isSome(cloud.maybeEveryCall)) return cloud.maybeEveryCall.value();
  if (Option.isNone(maybeToken)) return Response.json({ message: LEAK }, { status: 401 });
  const token = maybeToken.value;
  if (cloud.notJson) return new Response(`<html>${LEAK}</html>`);
  if (Option.exists(cloud.maybeFailing, (failing) => path.includes(failing))) return Response.json({ message: LEAK }, { status: 500 });
  if (request.method === "POST") cloud.writes += 1;
  /** What the path has where `pattern` has its groups. */
  const partsOf = (pattern: RegExp): Option.Option<ReadonlyArray<string>> =>
    Option.map(Option.fromNullOr(pattern.exec(path)), (found) => found.slice(1).map(decodeURIComponent));
  const partOf = (pattern: RegExp): Option.Option<string> => Option.flatMap(partsOf(pattern), Arr.head);
  const newToken = () => Schema.decodeSync(Schema.fromJsonString(NewToken))(body);

  if (path === "/create_personal_access_token") {
    // The Convex CLI spends the device's access token here, once.
    if (token.kind !== "device") return forbidden();
    const { name, expiresAt } = newToken();
    return Response.json({ accessToken: issue("personal", { name, maybeTeam: Option.none(), maybeExpiresAt: expiresAt }).secret });
  }
  if (path === "/delete_personal_access_token") return token.kind === "personal" ? endToken(body, ({ kind }) => kind === "personal") : forbidden();
  if (token.kind === "device") return Response.json({ message: LEAK }, { status: 401 });
  if (path === "/token_details") {
    if (token.kind !== "team") return Response.json({ message: LEAK }, { status: 400 });
    const details = { id: 9000 + cloud.issued.indexOf(token), name: token.name, createTime: 1_765_000_000_000 };
    return Response.json(
      cloud.projectToken ? { ...details, projectId: 2, type: "projectToken" } : { ...details, teamId: Option.getOrThrow(token.maybeTeam), type: "teamToken" },
    );
  }
  const maybeDeploymentName = partOf(/^\/deployments\/([^/]+)$/);
  if (Option.isSome(maybeDeploymentName)) {
    const maybeDeployment = Arr.findFirst(cloud.deployments, ({ name }) => name === maybeDeploymentName.value);
    const isReached = Option.exists(maybeDeployment, ({ projectId }) => cloud.projects.some(({ id, team }) => id === projectId && reaches(token, team)));
    return Option.isNone(maybeDeployment) || !isReached ? missing() : Response.json(deploymentAnswer(maybeDeployment.value));
  }
  const maybeProjectId = partOf(/^\/projects\/(\d+)$/);
  if (Option.isSome(maybeProjectId)) {
    const maybeProject = Arr.findFirst(cloud.projects, ({ id, team }) => String(id) === maybeProjectId.value && reaches(token, team));
    return Option.isNone(maybeProject) ? missing() : Response.json(projectAnswer(maybeProject.value));
  }
  const maybeOfTeam = Option.map(
    partsOf(/^\/teams\/(\d+)\/(.+)$/),
    flow(twoOf, ([team, call]) => ({ team: Number(team), call })),
  );
  if (Option.isSome(maybeOfTeam)) {
    const { team, call } = maybeOfTeam.value;
    if (!reaches(token, team)) return missing();
    if (call === "create_access_token") {
      if (token.kind !== "personal") return forbidden();
      const { name, expiresAt } = newToken();
      return Response.json(
        { accessToken: issue("team", { name, maybeTeam: Option.some(team), maybeExpiresAt: expiresAt }).secret, tokenType: "Bearer" },
        { status: 201 },
      );
    }
    if (call === "delete_access_token") return endToken(body, ({ kind, maybeTeam }) => kind === "team" && Option.contains(maybeTeam, team));
    if (call === "create_project") {
      const { projectName } = Schema.decodeSync(Schema.fromJsonString(NewProject))(body);
      const project = { id: cloud.projects.length + 100, slug: projectName, team };
      cloud.projects.push(project);
      return Response.json(project);
    }
    if (call === "projects") {
      const items = cloud.projects.filter((one) => one.team === team).map(projectAnswer);
      return Response.json({ items, pagination: { hasMore: false, ...wire('{"nextCursor":null}') } });
    }
    if (call === "list_deployments") {
      const teamProjectIds = new Set(cloud.projects.filter((one) => one.team === team).map(({ id }) => id));
      const items = cloud.deployments.filter(({ projectId }) => teamProjectIds.has(projectId)).map(deploymentAnswer);
      return Response.json({ items, pagination: { hasMore: false, ...wire('{"nextCursor":null}') } });
    }
    const maybeProject = Arr.findFirst(cloud.projects, (one) => one.team === team && `projects/${one.slug}` === call);
    return Option.isNone(maybeProject) ? new Response("{}", { status: 404 }) : Response.json(maybeProject.value);
  }
  const maybeOfProject = Option.map(
    partsOf(/^\/projects\/(\d+)\/(.+)$/),
    flow(twoOf, ([id, call]) => ({ id, call })),
  );
  if (Option.isSome(maybeOfProject)) {
    const { id, call } = maybeOfProject.value;
    const maybeProject = Arr.findFirst(cloud.projects, (one) => String(one.id) === id && reaches(token, one.team));
    if (Option.isNone(maybeProject)) return missing();
    if (call === "list_deployments") return Response.json(cloud.deployments.filter(({ projectId }) => String(projectId) === id).map(listedDeployment));
    if (call === "create_deployment") {
      const { slug } = maybeProject.value;
      const deployment = {
        projectId: Number(id),
        name: `d-${slug}`,
        deploymentType: "prod",
        maybeDeploymentUrl: Option.some(`https://d-${slug}.convex.cloud`),
        kind: "cloud",
      };
      cloud.deployments.push(deployment);
      return Response.json(listedDeployment(deployment));
    }
  }
  const maybeMinted = partOf(/^\/deployments\/([^/]+)\/create_deploy_key$/);
  if (Option.isSome(maybeMinted)) {
    cloud.deployKeys.push({ deployment: maybeMinted.value, ...Schema.decodeSync(Schema.fromJsonString(NewKey))(body) });
    return Response.json({ deployKey: `prod:${maybeMinted.value}|key-${cloud.deployKeys.length}` });
  }
  return new Response("{}", { status: 404 });
}

/** Both of Convex's servers on one address: the tests point CONVEX_MANAGEMENT_API_URL and CONVEX_AUTH_URL at it. */
export const serveManagementApi = () =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = await request.text();
      cloud.seen.push({ method: request.method, path: url.pathname, body, maybeAuthorization: Option.fromNullOr(request.headers.get("authorization")) });
      const maybeOverride = Option.filter(cloud.maybeOverride, ({ path }) => url.pathname.endsWith(path));
      if (Option.isSome(maybeOverride)) return maybeOverride.value.answer();
      if (request.method === "GET" && url.pathname === "/.well-known/openid-configuration") return Response.json(discoveryDocument(url.origin));
      if (request.method === "POST" && url.pathname.startsWith("/oauth2/")) return signInServer(url.pathname, new URLSearchParams(body));
      const maybeUsageMatch = Option.fromNullOr(/^\/deployment\/([^/]+)\/api\/v1\/get_current_usage$/.exec(url.pathname));
      if (request.method === "GET" && Option.isSome(maybeUsageMatch)) {
        const deploymentName = decodeURIComponent(Option.getOrElse(Arr.get(maybeUsageMatch.value, 1), () => ""));
        const maybeConvexAuth = pipe(
          Option.fromNullOr(request.headers.get("authorization")),
          Option.filter((header) => header.startsWith("Convex ")),
          Option.map((header) => header.slice("Convex ".length)),
          Option.flatMap((secret) => Option.fromUndefinedOr(cloud.live.get(secret))),
        );
        if (Option.isNone(maybeConvexAuth)) return Response.json({ message: LEAK }, { status: 401 });
        if (cloud.failingUsageDeployments.has(deploymentName)) return Response.json({ message: LEAK }, { status: 503 });
        const maybeUsage = Option.fromUndefinedOr(cloud.usageByDeployment.get(deploymentName));
        if (Option.isNone(maybeUsage)) return Response.json({ seedStatus: "complete", metrics: {} });
        return Response.json(maybeUsage.value);
      }
      return await managementApi(request, url.pathname, body);
    },
  });
