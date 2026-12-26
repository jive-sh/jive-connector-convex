/**
 * Convex's Management API and its sign-in server as these tests serve them, on this machine only: nothing here reaches
 * Convex. The sign-in server's discovery document is the one https://auth.convex.dev answered on 2026-12-10, with this
 * server's address in place of Convex's. Its device-grant answers are RFC 8628's, as the openid-client 5.7.1 the Convex
 * CLI bundles reads them. The Management API's answers have the fields Convex's spec gives them
 * (https://api.convex.dev/v1/openapi.json, read on 2026-12-10). None was recorded from a live sign-in.
 */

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
interface Deployment {
  readonly projectId: number;
  readonly name: string;
  readonly deploymentType: string;
  readonly deploymentUrl: string;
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
  readonly team: number | null;
  readonly expiresAt: number | null;
}
export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly body: string;
  readonly authorization: string | null;
}

export const cloud = {
  projects: [] as Array<Project>,
  deployments: [] as Array<Deployment>,
  deployKeys: [] as Array<MintedKey>,
  /** Every token issued, in order, and the ones Convex still takes. */
  issued: [] as Array<IssuedToken>,
  live: new Map<string, IssuedToken>(),
  /** The teams the account that signs in is in. */
  memberOf: [TEAM, OTHER_TEAM] as Array<number>,
  /** What the token endpoint answers a device code, until the person approves. */
  device: "authorization_pending" as "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | "approved",
  /** Approves DEVICE_CODE without a start, as if the person had already clicked: how tests connect quickly. */
  approvesEveryDeviceCode: false,
  /** Where the device answer sends the person. Set another to see it refused. */
  verificationUrl: VERIFICATION_URL,
  /** Fields that replace the discovery document's, to see one naming another server refused. */
  discovery: {} as Record<string, string>,
  /** Part of a path whose calls are answered with an error. */
  failing: undefined as string | undefined,
  /** What every call made with the sign-in's token is answered with, however good the token. */
  everyCall: undefined as (() => Response) | undefined,
  notJson: false,
  /** Whether `/token_details` calls every token a project token. */
  projectToken: false,
  /** How many Management API calls would have changed something. */
  writes: 0,
  seen: [] as Array<Seen>,
};

const addServer = (slug: string, id: number, team = TEAM) => {
  cloud.projects.push({ id, slug, team });
  cloud.deployments.push({ projectId: id, name: `d-${slug}`, deploymentType: "prod", deploymentUrl: `https://d-${slug}.convex.cloud`, kind: "cloud" });
};

const issue = (kind: IssuedToken["kind"], input: { readonly name: string; readonly team?: number; readonly expiresAt?: number | null }): IssuedToken => {
  const token: IssuedToken = { secret: `convex-${kind}-token-${cloud.issued.length + 1}`, kind, name: input.name, team: input.team ?? null, expiresAt: input.expiresAt ?? null };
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
  Object.assign(cloud, {
    projects: [], deployments: [], deployKeys: [], issued: [], live: new Map(), memberOf: [TEAM, OTHER_TEAM],
    device: "authorization_pending", approvesEveryDeviceCode: false, verificationUrl: VERIFICATION_URL, discovery: {},
    failing: undefined, everyCall: undefined, notJson: false, projectToken: false, writes: 0, seen: [],
  });
  addServer("jive-server", 1);
  addServer("acme", 2);
  addServer("other", 3);
  addServer("elsewhere", 4, OTHER_TEAM);
  cloud.live.set(TOKEN, { secret: TOKEN, kind: "team", name: "the installing app's", team: TEAM, expiresAt: null });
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
  if (form.get("client_id") !== CLIENT_ID || form.has("client_secret")) return refuse("invalid_client");
  if (path === "/oauth2/device_authorization") {
    if (form.get("scope") !== "openid") return refuse("invalid_scope");
    return Response.json({
      device_code: DEVICE_CODE, user_code: USER_CODE, verification_uri: cloud.verificationUrl,
      verification_uri_complete: `${cloud.verificationUrl}?user_code=${USER_CODE}`, expires_in: 900, interval: 5,
    });
  }
  if (path !== "/oauth2/token") return refuse("invalid_request");
  if (form.get("grant_type") !== DEVICE_GRANT) return refuse("unsupported_grant_type");
  if (form.get("device_code") !== DEVICE_CODE) return refuse("invalid_grant");
  if (!cloud.approvesEveryDeviceCode && cloud.device !== "approved") return refuse(cloud.device);
  const token = issue("device", { name: "the device's access token", expiresAt: Date.now() + 5 * 60 * 1000 });
  return Response.json({ access_token: token.secret, token_type: "Bearer", expires_in: 300, scope: "openid" });
}

/** Whether `token` may act on `team`: a team token of that team, or a personal token of one of its members. */
const reaches = (token: IssuedToken, team: number): boolean =>
  (token.kind === "team" && token.team === team) || (token.kind === "personal" && cloud.memberOf.includes(team));

const projectAnswer = (project: Project) => ({
  id: project.id, name: project.slug, slug: project.slug, teamId: project.team, teamSlug: `team-${project.team}`, createTime: 1_765_000_000_000,
  prodDeploymentName: cloud.deployments.find(({ projectId, deploymentType }) => projectId === project.id && deploymentType === "prod")?.name ?? null,
  devDeploymentName: null, prodDeploymentReference: "production", devDeploymentReference: null, tags: [],
});

const deploymentAnswer = (deployment: Deployment) => ({
  id: deployment.projectId * 100, name: deployment.name, createTime: 1_765_000_000_000, lastDeployTime: null, deploymentType: deployment.deploymentType,
  projectId: deployment.projectId, creator: null, previewIdentifier: null, region: "aws-us-east-1", isDefault: true, reference: "production",
  dashboardEditConfirmation: null, deploymentUrl: deployment.deploymentUrl, expiresAt: null, class: "s16", sendLogsToClient: null, kind: deployment.kind,
});

async function managementApi(request: Request, path: string, body: string): Promise<Response> {
  const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  const token = cloud.live.get(bearer);
  if (cloud.everyCall !== undefined) return cloud.everyCall();
  if (token === undefined || (token.expiresAt !== null && token.expiresAt <= Date.now())) return Response.json({ message: LEAK }, { status: 401 });
  if (cloud.notJson) return new Response(`<html>${LEAK}</html>`);
  if (cloud.failing !== undefined && path.includes(cloud.failing)) return Response.json({ message: LEAK }, { status: 500 });
  const missing = () => Response.json({ message: LEAK }, { status: 404 });
  const json = (): any => JSON.parse(body);
  if (request.method === "POST") cloud.writes += 1;

  if (path === "/create_personal_access_token") {
    // The Convex CLI spends the device's access token here, once.
    if (token.kind !== "device") return Response.json({ message: LEAK }, { status: 403 });
    const { name, expiresAt } = json();
    return Response.json({ accessToken: issue("personal", { name, expiresAt: expiresAt ?? null }).secret });
  }
  if (path === "/delete_personal_access_token") {
    if (token.kind !== "personal") return Response.json({ message: LEAK }, { status: 403 });
    const { id } = json();
    const target = [...cloud.live.values()].find((one) => one.kind === "personal" && (one.secret === id || one.name === id));
    if (target === undefined) return missing();
    cloud.live.delete(target.secret);
    return new Response(null, { status: 200 });
  }
  if (token.kind === "device") return Response.json({ message: LEAK }, { status: 401 });
  if (path === "/token_details") {
    if (token.kind !== "team") return Response.json({ message: LEAK }, { status: 400 });
    const details = { id: 9000 + cloud.issued.indexOf(token), name: token.name, createTime: 1_765_000_000_000 };
    return Response.json(cloud.projectToken ? { ...details, projectId: 2, type: "projectToken" } : { ...details, teamId: token.team, type: "teamToken" });
  }
  const deploymentByName = path.match(/^\/deployments\/([^/]+)$/);
  if (deploymentByName !== null) {
    const deployment = cloud.deployments.find(({ name }) => name === decodeURIComponent(deploymentByName[1]!));
    const project = cloud.projects.find(({ id }) => id === deployment?.projectId);
    return deployment === undefined || project === undefined || !reaches(token, project.team) ? missing() : Response.json(deploymentAnswer(deployment));
  }
  const projectById = path.match(/^\/projects\/(\d+)$/);
  if (projectById !== null) {
    const project = cloud.projects.find(({ id }) => String(id) === projectById[1]);
    return project === undefined || !reaches(token, project.team) ? missing() : Response.json(projectAnswer(project));
  }
  const teamPath = path.match(/^\/teams\/(\d+)\/(.+)$/);
  if (teamPath !== null && !reaches(token, Number(teamPath[1]))) return missing();
  if (teamPath !== null && teamPath[2] === "create_access_token") {
    if (token.kind !== "personal") return Response.json({ message: LEAK }, { status: 403 });
    const { name, expiresAt } = json();
    return Response.json({ accessToken: issue("team", { name, team: Number(teamPath[1]), expiresAt: expiresAt ?? null }).secret, tokenType: "Bearer" }, { status: 201 });
  }
  if (teamPath !== null && teamPath[2] === "delete_access_token") {
    const { id } = json();
    const target = [...cloud.live.values()].find((one) => one.kind === "team" && one.team === Number(teamPath[1]) && (one.secret === id || one.name === id));
    if (target === undefined) return missing();
    cloud.live.delete(target.secret);
    return new Response(null, { status: 200 });
  }
  const found = path.match(/^\/teams\/(\d+)\/projects\/([^/]+)$/);
  if (found !== null) {
    const project = cloud.projects.find(({ team, slug }) => String(team) === found[1] && slug === decodeURIComponent(found[2]!));
    return project === undefined ? new Response("{}", { status: 404 }) : Response.json(project);
  }
  if (teamPath !== null && teamPath[2] === "create_project") {
    const project = { id: cloud.projects.length + 100, slug: String(json().projectName), team: Number(teamPath[1]) };
    cloud.projects.push(project);
    return Response.json(project);
  }
  const projectPath = path.match(/^\/projects\/(\d+)\/(.+)$/);
  const projectOfPath = cloud.projects.find(({ id }) => String(id) === projectPath?.[1]);
  if (projectPath !== null && (projectOfPath === undefined || !reaches(token, projectOfPath.team))) return missing();
  if (projectPath !== null && projectPath[2] === "list_deployments") return Response.json(cloud.deployments.filter(({ projectId }) => String(projectId) === projectPath[1]));
  if (projectPath !== null && projectPath[2] === "create_deployment") {
    const deployment = { projectId: Number(projectPath[1]), name: `d-${projectOfPath!.slug}`, deploymentType: "prod", deploymentUrl: `https://d-${projectOfPath!.slug}.convex.cloud`, kind: "cloud" };
    cloud.deployments.push(deployment);
    return Response.json(deployment);
  }
  const minting = path.match(/^\/deployments\/([^/]+)\/create_deploy_key$/);
  if (minting !== null) {
    cloud.deployKeys.push({ deployment: minting[1]!, ...json() });
    return Response.json({ deployKey: `prod:${minting[1]}|key-${cloud.deployKeys.length}` });
  }
  return new Response("{}", { status: 404 });
}

/** Both of Convex's servers on one address: the tests point CONVEX_MANAGEMENT_API_URL and CONVEX_AUTH_URL at it. */
export const serveManagementApi = () => Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const url = new URL(request.url);
    const body = await request.text();
    cloud.seen.push({ method: request.method, path: url.pathname, body, authorization: request.headers.get("authorization") });
    if (request.method === "GET" && url.pathname === "/.well-known/openid-configuration") return Response.json(discoveryDocument(url.origin));
    if (request.method === "POST" && url.pathname.startsWith("/oauth2/")) return signInServer(url.pathname, new URLSearchParams(body));
    return await managementApi(request, url.pathname, body);
  },
});
