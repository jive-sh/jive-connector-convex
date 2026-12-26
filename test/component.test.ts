import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Option } from "effect";
import { SERVER_RESOURCES } from "../src/component/credential";
import { blobOfCredential } from "../src/component/managedCredential";
import schema from "../src/component/schema";
import { REFUSALS } from "../src/component/signIn";
import {
  CLIENT_ID, DEVICE_CODE, OTHER_TEAM, TEAM, TOKEN, USER_CODE, VERIFICATION_URL,
  cloud, formsTo, issuedTokens, liveTokens, resetCloud, secrets, serveManagementApi,
} from "./fakeManagementApi";

/** The component's own functions on an in-memory Convex: the check in front of Convex's API, and that API's fake behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/servers.ts": () => import("../src/component/servers"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "CONVEX_MANAGEMENT_API_URL", "CONVEX_AUTH_URL", "CONVEX_CLOUD_URL"] as const;
const before = new Map(ENVIRONMENT.map((name) => [name, process.env[name]]));

const DEPLOYER = { holder: "repository:r1", organization: "org-acme" };
const JOB = { repository: { id: "r1", owner: "acme", name: "acme-organization" }, environment: "latest", step: "deploy", idToken: null };
const DEPLOY = { resourceType: "server", instance: "acme", permission: "deploy" };
/** A credential the installing app writes from its own records: its own team token, which it never asks to be ended. */
const blobFor = (name: string, url: string | null) =>
  blobOfCredential({ teamToken: TOKEN, team: TEAM, serverName: name, maybeServerUrl: Option.fromNullOr(url), ownProject: "jive-server", endable: false });

let api: ReturnType<typeof serveManagementApi>;
let t: TestConvex<typeof schema>;
let acme: string;
let other: string;

const run = (name: string, args: Record<string, unknown>) => t.action(makeFunctionReference<"action">(name), args);
const connect = async (name: string) => {
  const answer = await run("connection:connect", { requested: [...SERVER_RESOURCES], organization: `org-${name}`, reach: [name], blob: blobFor(name, `https://d-${name}.convex.cloud`) });
  if (answer.status !== "connected") throw new Error(JSON.stringify(answer));
  return answer.connection as string;
};
/** What the server grants, on the connection it knows is this organization's. */
const allow = (connection: string, holder: string, grants: ReadonlyArray<typeof DEPLOY & { readonly immutableId?: string }>, organization = organizationOf(connection)) =>
  t.mutation(makeFunctionReference<"mutation">("connection:allow"), { connection, organization, holder, grants: [...grants] });
const organizationOf = (connection: string) => connection === acme ? "org-acme" : connection === other ? "org-other" : "org-fresh";
const issue = (input: { readonly connection?: string; readonly caller?: typeof DEPLOYER; readonly grant?: typeof DEPLOY; readonly job?: Partial<typeof JOB> } = {}) =>
  run("connection:issue", { connection: input.connection ?? acme, caller: input.caller ?? DEPLOYER, grant: input.grant ?? DEPLOY, job: { ...JOB, ...input.job } });
const connectionsOf = (organization: string) => t.run(async (ctx) => (await ctx.db.query("connections").collect()).filter((one) => one.organization === organization));

beforeAll(() => { api = serveManagementApi(); });
afterAll(() => {
  api.stop(true);
  for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});
beforeEach(async () => {
  resetCloud();
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  process.env["CONVEX_MANAGEMENT_API_URL"] = `http://127.0.0.1:${api.port}`;
  process.env["CONVEX_AUTH_URL"] = `http://127.0.0.1:${api.port}`;
  // The deployment the component runs on, as Convex names it to every function: acme's server.
  process.env["CONVEX_CLOUD_URL"] = "https://d-acme.convex.cloud";
  t = convexTest(schema, modules);
  acme = await connect("acme");
  other = await connect("other");
  cloud.seen = [];
});

describe("a deploy job", () => {
  test("with the grant gets a key for its organization's server, and the token is in nothing it gets", async () => {
    await allow(acme, DEPLOYER.holder, [DEPLOY]);
    const answer = await issue();
    expect(answer).toMatchObject({ status: "issued", variables: { CONVEX_DEPLOY_KEY: "prod:d-acme|key-1" } });
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
  });

  test("with no grant gets nothing, and Convex isn't asked to make anything", async () => {
    expect(await issue()).toMatchObject({ status: "refused" });
    await allow(acme, "repository:r2", [DEPLOY]);
    expect(await issue()).toMatchObject({ status: "refused" });
    expect(cloud.writes).toBe(0);
  });

  test("of another organization is refused with this organization's connection, and with its own can't name this server", async () => {
    await allow(acme, DEPLOYER.holder, [DEPLOY]);
    expect(await issue({ caller: { ...DEPLOYER, organization: "org-other" } })).toMatchObject({ status: "refused" });
    await allow(other, DEPLOYER.holder, [DEPLOY, { ...DEPLOY, instance: "*" }]);
    expect(await issue({ connection: other, caller: { ...DEPLOYER, organization: "org-other" } })).toMatchObject({ status: "refused" });
    expect(cloud.deployKeys).toEqual([]);
  });

  test("with a grant on every server gets a key for one, never for Jive's own", async () => {
    await allow(acme, DEPLOYER.holder, [{ ...DEPLOY, instance: "*" }]);
    for (const instance of ["*", "other", "jive-server", "acme/other", "acme%2fother", "acme ", "../acme", ""]) expect(await issue({ grant: { ...DEPLOY, instance } })).toMatchObject({ status: "refused" });
    expect(await issue()).toMatchObject({ status: "issued" });
    expect(cloud.deployKeys.map(({ deployment }) => deployment)).toEqual(["d-acme"]);
  });

  test("with a matching pinned grant gets a key only while the deployment matches one of its pins", async () => {
    await allow(acme, DEPLOYER.holder, [{ ...DEPLOY, immutableId: "d-acme-before" }, { ...DEPLOY, immutableId: "d-acme" }]);
    expect(await issue()).toMatchObject({ status: "issued" });
    cloud.deployments = cloud.deployments.map((deployment) => deployment.name === "d-acme" ? { ...deployment, name: "d-acme-again" } : deployment);
    expect(await issue()).toMatchObject({ status: "refused" });
    expect(cloud.deployKeys).toHaveLength(1);
  });

  test("is granted nothing by another organization's say", async () => {
    await allow(acme, DEPLOYER.holder, [DEPLOY], "org-other").catch(() => null);
    expect(await issue()).toMatchObject({ status: "refused" });
    expect(cloud.writes).toBe(0);
  });

  test("may deploy and no more: it creates, lists and removes nothing", async () => {
    await allow(acme, DEPLOYER.holder, [DEPLOY]);
    const args = { connection: acme, caller: DEPLOYER };
    expect(await run("servers:create", { ...args, spec: { name: "acme", hosting: { kind: "managed", region: "aws-us-east-1" } } })).toMatchObject({ status: "refused" });
    expect(await run("servers:list", { ...args, parent: {} })).toMatchObject({ status: "refused" });
    expect(await run("servers:remove", { ...args, id: "acme" })).toMatchObject({ status: "refused" });
    expect(await run("servers:update", { ...args, id: "acme", changes: {} })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toBe(0);
  });

  test("gets a key only as a deploy job, not as a build or context one", async () => {
    await allow(acme, DEPLOYER.holder, [DEPLOY]);
    for (const step of ["build", "context"]) expect(await issue({ job: { step } })).toMatchObject({ status: "refused" });
    expect(cloud.deployKeys).toEqual([]);
  });
});

describe("the team token", () => {
  test("is sealed at rest, and in no function's answer", async () => {
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").collect());
    expect(stored).toHaveLength(2);
    expect(JSON.stringify(stored)).not.toContain(TOKEN);
    expect(JSON.stringify(await t.query(makeFunctionReference<"query">("connection:status"), { connection: acme, organization: "org-acme" }))).not.toContain(TOKEN);
  });

  test("is replaced by connecting again, which keeps the grants and ends nothing at Convex", async () => {
    await allow(acme, DEPLOYER.holder, [DEPLOY]);
    const writes = cloud.writes;
    expect(await connect("acme")).toBe(acme);
    expect(cloud.writes).toBe(writes);
    expect(await issue()).toMatchObject({ status: "issued" });
  });

  test("an installing app wrote outlives a disconnect, since every organization's connection seals the same one", async () => {
    await allow(other, "repository:r9", [{ ...DEPLOY, instance: "other" }]);
    expect(await run("connection:disconnect", { connection: acme, organization: "org-acme" })).toMatchObject({ status: "disconnected" });
    expect(cloud.live.has(TOKEN)).toBe(true);
    expect(cloud.seen.filter(({ path }) => path.endsWith("/delete_access_token"))).toEqual([]);
    expect(await issue({ connection: other, caller: { holder: "repository:r9", organization: "org-other" }, grant: { ...DEPLOY, instance: "other" } })).toMatchObject({ status: "issued" });
    expect(await issue()).toMatchObject({ status: "refused" });
  });

  test("is not stored without a usable CONNECTION_KEY", async () => {
    process.env["CONNECTION_KEY"] = "";
    expect(await run("connection:connect", { requested: [...SERVER_RESOURCES], organization: "org-new", reach: ["new"], blob: blobFor("new", null) })).toMatchObject({ status: "refused" });
  });

  test("is sent only over HTTPS or to 127.0.0.1", async () => {
    await allow(acme, DEPLOYER.holder, [DEPLOY]);
    // The fake answers at this address too, so only the check on the address can refuse it.
    process.env["CONVEX_MANAGEMENT_API_URL"] = `http://localhost:${api.port}`;
    const answer = await issue().catch((error: unknown) => ({ status: "threw", error: String(error) }));
    expect(answer.status).not.toBe("issued");
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
    expect(cloud.deployKeys).toEqual([]);
  });
});

test("an organization's owner may be given the right to create its server, and only its own", async () => {
  const caller = { holder: "account:a1", organization: "org-fresh" };
  const connected = await run("connection:connect", { requested: [...SERVER_RESOURCES], organization: "org-fresh", reach: ["fresh"], blob: blobFor("fresh", null) });
  await allow(connected.connection, caller.holder, [{ ...DEPLOY, instance: "fresh", permission: "administer" }]);
  const create = (name: string) => run("servers:create", { connection: connected.connection, caller, spec: { name, hosting: { kind: "managed", region: "aws-us-east-1" } } });
  for (const name of ["other", "jive-server", "FRESH"]) expect(await create(name)).toMatchObject({ status: "refused" });
  expect(cloud.writes).toBe(0);
  expect(await create("fresh")).toMatchObject({ status: "ready", resource: { id: "fresh", url: "https://d-fresh.convex.cloud" } });
});

describe("the Convex CLI's device sign-in", () => {
  const OWNER = "owner";
  /** What an organization's server hands poll: its organization, reaching the GitHub owner of its repositories. */
  const usesOf = (organization: string) => [{ organization, reach: [`${organization}-github-owner`] }];
  const start = (organization = "acme") => run("deviceSignIn:start", { owner: OWNER, organization, requested: [...SERVER_RESOURCES] });
  const poll = (requestId: string, organization = "acme") => run("deviceSignIn:poll", { owner: OWNER, requestId, organization, uses: usesOf(organization) });
  const permitPoll = () => t.run(async ({ db }) => {
    const row = await db.query("deviceSignIns").withIndex("by_owner", (q) => q.eq("owner", OWNER)).unique();
    if (row?.state.status !== "waiting") throw new Error("Expected a waiting sign-in");
    await db.patch(row._id, { state: { ...row.state, pollAt: Date.now() - 1 } });
  });
  /** A sign-in the person approves at once. */
  const signIn = async (organization = "acme") => {
    const begun = await start(organization);
    if (begun.status !== "started") throw new Error(JSON.stringify(begun));
    await permitPoll();
    cloud.device = "approved";
    return await poll(begun.requestId, organization);
  };
  const refusedFor = (code: keyof typeof REFUSALS) => ({ status: "refused", reason: `connecting failed: ${REFUSALS[code]}` });
  const minted = () => liveTokens("team").filter(({ secret }) => secret !== TOKEN);
  const callsTo = (ending: string) => cloud.seen.filter(({ path }) => path.endsWith(ending));

  test("shows Convex's page and code, keeps the device code sealed, and once approved seals a team token and deletes the personal one", async () => {
    const begun = await start();
    expect(begun).toMatchObject({ status: "started", userCode: USER_CODE, verificationUrl: VERIFICATION_URL, verificationUrlComplete: `${VERIFICATION_URL}?user_code=${USER_CODE}`, pollAfterMs: 5000 });
    expect(formsTo("/oauth2/device_authorization")).toEqual([{ client_id: CLIENT_ID, scope: "openid" }]);
    expect(JSON.stringify(begun)).not.toContain(DEVICE_CODE);
    expect(JSON.stringify(await t.run(({ db }) => db.query("deviceSignIns").collect()))).not.toContain(DEVICE_CODE);

    expect(await poll(begun.requestId)).toMatchObject({ status: "pending" });
    expect(formsTo("/oauth2/token")).toEqual([]);
    await permitPoll();
    expect(await poll(begun.requestId)).toEqual({ status: "pending", pollAfterMs: 5000 });
    await permitPoll();
    cloud.device = "slow_down";
    expect(await poll(begun.requestId)).toEqual({ status: "pending", pollAfterMs: 10000 });
    expect(formsTo("/oauth2/token")).toEqual([1, 2].map(() => ({ client_id: CLIENT_ID, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: DEVICE_CODE })));
    expect(issuedTokens("personal")).toEqual([]);

    await permitPoll();
    cloud.device = "approved";
    const signedInAt = Date.now();
    const connected = await poll(begun.requestId);
    expect(connected).toMatchObject({ status: "connected", account: `Convex team ${TEAM}` });
    expect(await poll(begun.requestId)).toEqual(connected);

    // The device's token made one personal token, which made one team token with no expiry, and was then deleted.
    const [device] = issuedTokens("device");
    const [personal] = issuedTokens("personal");
    expect(issuedTokens("personal")).toHaveLength(1);
    expect(liveTokens("personal")).toEqual([]);
    expect(personal!.expiresAt).toBeGreaterThanOrEqual(signedInAt + 35 * 60 * 1000);
    expect(personal!.expiresAt).toBeLessThanOrEqual(Date.now() + 35 * 60 * 1000);
    expect(minted()).toEqual([expect.objectContaining({ team: TEAM, expiresAt: null, name: expect.stringMatching(/^jive-acme-/) })]);
    expect(callsTo("/create_personal_access_token").map(({ authorization }) => authorization)).toEqual([`Bearer ${device!.secret}`]);
    expect(callsTo("/create_access_token").map(({ authorization, body }) => ({ authorization, body: JSON.parse(body) }))).toEqual([
      { authorization: `Bearer ${personal!.secret}`, body: { name: minted()[0]!.name } },
    ]);
    expect(callsTo("/delete_personal_access_token").map(({ authorization, body }) => ({ authorization, body: JSON.parse(body) }))).toEqual([
      { authorization: `Bearer ${personal!.secret}`, body: { id: personal!.secret } },
    ]);

    // The connection is the organization's, reaches its one server, and holds no token where it can be read.
    const [stored] = await connectionsOf("acme");
    expect(stored).toMatchObject({ _id: connected.connectionId, reach: ["acme"], account: { id: String(TEAM), name: `Convex team ${TEAM}` }, resources: SERVER_RESOURCES, expiresAt: null, refreshable: false });
    for (const secret of secrets()) {
      expect(JSON.stringify(await t.run(async (ctx) => ({ connections: await ctx.db.query("connections").collect(), signIns: await ctx.db.query("deviceSignIns").collect() })))).not.toContain(secret);
      expect(JSON.stringify(connected)).not.toContain(secret);
    }

    // Its team token serves a deploy job as before: the key is made with that token, for acme's deployment.
    const caller = { holder: DEPLOYER.holder, organization: "acme" };
    await allow(connected.connectionId, caller.holder, [DEPLOY], "acme");
    expect(await issue({ connection: connected.connectionId, caller })).toMatchObject({ status: "issued", variables: { CONVEX_DEPLOY_KEY: "prod:d-acme|key-1" } });
    expect(callsTo("/create_deploy_key").map(({ authorization }) => authorization)).toEqual([`Bearer ${minted()[0]!.secret}`]);
    expect(cloud.projects.map(({ slug }) => slug)).toEqual(["jive-server", "acme", "other", "elsewhere"]);
  });

  test("refuses a server whose deployment is in another team than the organization's project, and deletes every token it made", async () => {
    process.env["CONVEX_CLOUD_URL"] = "https://d-elsewhere.convex.cloud";
    expect(await signIn()).toEqual(refusedFor("notTheServersTeam"));
    expect(issuedTokens("team").filter(({ secret }) => secret !== TOKEN).map(({ team }) => team)).toEqual([OTHER_TEAM]);
    expect(minted()).toEqual([]);
    expect(issuedTokens("personal")).toHaveLength(1);
    expect(liveTokens("personal")).toEqual([]);
    expect(await connectionsOf("acme")).toEqual([]);
  });

  test("refuses a server the account that signed in can't see, makes no team token, and deletes the personal one", async () => {
    cloud.memberOf = [OTHER_TEAM];
    expect(await signIn()).toEqual(refusedFor("serverUnseen"));
    expect(issuedTokens("team").filter(({ secret }) => secret !== TOKEN)).toEqual([]);
    expect(issuedTokens("personal")).toHaveLength(1);
    expect(liveTokens("personal")).toEqual([]);
    expect(await connectionsOf("acme")).toEqual([]);
  });

  test("deletes the personal token even when Convex won't make the team token", async () => {
    cloud.failing = "create_access_token";
    expect(await signIn()).toEqual(refusedFor("noTeamToken"));
    expect(minted()).toEqual([]);
    expect(issuedTokens("personal")).toHaveLength(1);
    expect(liveTokens("personal")).toEqual([]);
    expect(await connectionsOf("acme")).toEqual([]);
  });

  test("ends the sign-in and deletes the team token when Convex won't delete the personal one", async () => {
    cloud.failing = "delete_personal_access_token";
    expect(await signIn()).toEqual(refusedFor("personalTokenKept"));
    expect(issuedTokens("team").filter(({ secret }) => secret !== TOKEN)).toHaveLength(1);
    expect(minted()).toEqual([]);
    expect(liveTokens("personal")).toEqual([expect.objectContaining({ expiresAt: expect.any(Number) })]);
    expect(await connectionsOf("acme")).toEqual([]);
  });

  test.each([
    { convexAnswer: "access_denied", expected: { status: "denied", reason: REFUSALS.denied } },
    { convexAnswer: "expired_token", expected: { status: "expired" } },
  ] as const)("reports Convex's $convexAnswer as $expected.status, and makes no token", async ({ convexAnswer, expected }) => {
    const begun = await start();
    await permitPoll();
    cloud.device = convexAnswer;
    expect(await poll(begun.requestId)).toEqual(expected);
    expect(await poll(begun.requestId)).toEqual(expected);
    expect(cloud.issued).toEqual([]);
    expect(await connectionsOf("acme")).toEqual([]);
  });

  test("refuses a server outside Convex's cloud before Convex is asked for a token", async () => {
    for (const address of ["https://convex.example.com", "https://d-acme.convex.cloud/", "http://d-acme.convex.cloud", "https://d-acme.convex.site"]) {
      process.env["CONVEX_CLOUD_URL"] = address;
      expect(await signIn()).toEqual(refusedFor("notACloudServer"));
    }
    expect(formsTo("/oauth2/token")).toEqual([]);
    expect(cloud.issued).toEqual([]);
  });

  test("refuses to sign in as Jive's own server, before Convex is asked for a token", async () => {
    process.env["CONVEX_CLOUD_URL"] = "https://d-jive-server.convex.cloud";
    expect(await signIn("jive-server")).toEqual(refusedFor("ownProject"));
    expect(cloud.issued).toEqual([]);
  });

  test("deletes the team token it replaces, and the one it holds when disconnected", async () => {
    const first = await signIn();
    const [firstToken] = minted();
    const second = await signIn();
    expect(second).toMatchObject({ status: "connected", connectionId: first.connectionId });
    expect(minted()).toEqual([expect.objectContaining({ team: TEAM })]);
    expect(minted()[0]!.secret).not.toBe(firstToken!.secret);
    expect(await run("connection:disconnect", { connection: first.connectionId, organization: "acme" })).toEqual({ status: "disconnected" });
    expect(minted()).toEqual([]);
    expect(liveTokens("personal")).toEqual([]);
    expect(await connectionsOf("acme")).toEqual([]);
  });

  test("keeps the connection when Convex won't delete its team token, so disconnecting can be tried again", async () => {
    await signIn();
    const [stored] = await connectionsOf("acme");
    cloud.failing = "delete_access_token";
    expect(await run("connection:disconnect", { connection: stored!._id, organization: "acme" })).toMatchObject({ status: "refused" });
    expect(await connectionsOf("acme")).toHaveLength(1);
    cloud.failing = undefined;
    expect(await run("connection:disconnect", { connection: stored!._id, organization: "acme" })).toEqual({ status: "disconnected" });
    expect(minted()).toEqual([]);
  });

  test("refuses a page that isn't on Convex's sign-in server", async () => {
    cloud.verificationUrl = "https://auth.example.test/activate";
    expect(await start()).toMatchObject({ status: "refused" });
    expect(await t.run(({ db }) => db.query("deviceSignIns").collect())).toEqual([]);
  });

  /** Another origin that reaches the same fake, so a request sent there would show in what the fake saw. */
  const elsewhere = () => `http://localhost:${api.port}`;
  const discoveries: ReadonlyArray<{ readonly name: string; readonly discovery: () => Record<string, string> }> = [
    { name: "another issuer", discovery: () => ({ issuer: "https://auth.convex.dev" }) },
    { name: "a device endpoint on another server", discovery: () => ({ device_authorization_endpoint: `${elsewhere()}/oauth2/device_authorization` }) },
    { name: "a token endpoint on another server", discovery: () => ({ token_endpoint: `${elsewhere()}/oauth2/token` }) },
  ];
  test.each(discoveries)("refuses a discovery document naming $name, and sends it nothing", async ({ discovery }) => {
    cloud.discovery = discovery();
    expect(await start()).toMatchObject({ status: "refused" });
    expect(cloud.seen.map(({ path }) => path)).toEqual(["/.well-known/openid-configuration"]);
  });

  test("sends a device code only over HTTPS or to 127.0.0.1", async () => {
    // The fake answers at this address too, so only the check on the address can refuse it.
    process.env["CONVEX_AUTH_URL"] = `http://localhost:${api.port}`;
    expect(await start()).toMatchObject({ status: "refused" });
    expect(cloud.seen).toEqual([]);
  });

  test("writes no token, code or device token to the logs, through a sign-in, a refused one and a disconnect", async () => {
    const written: Array<string> = [];
    const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
    const originals = methods.map((name) => ({ name, original: console[name] }));
    for (const name of methods) console[name] = (...args: Array<unknown>) => { written.push(args.map((one) => typeof one === "string" ? one : JSON.stringify(one) ?? String(one)).join(" ")); };
    try {
      const connected = await signIn();
      cloud.failing = "create_access_token";
      await signIn("other");
      cloud.failing = undefined;
      await run("connection:disconnect", { connection: connected.connectionId, organization: "acme" });
    } finally {
      for (const { name, original } of originals) console[name] = original;
    }
    expect(issuedTokens("personal")).toHaveLength(2);
    for (const secret of secrets()) expect(written.join("\n")).not.toContain(secret);
  });
});

test("the server is the only offer and a legacy connection still serves it", async () => {
  await t.run(async (ctx) => {
    const rows = await ctx.db.query("connections").collect();
    for (const row of rows) await ctx.db.patch(row._id, { resources: undefined });
  });
  const query = (name: string, args: Record<string, unknown>) => t.query(makeFunctionReference<"query">(name), args);
  expect(await query("connection:offers", {})).toMatchObject([{ ...SERVER_RESOURCES[0], permissions: ["deploy", "administer"] }]);
  expect(await query("connection:forOrganization", { organization: "org-acme" })).toMatchObject([{ connection: acme, resources: SERVER_RESOURCES }]);
  expect(await query("connection:request", { requested: [] })).toMatchObject({ status: "refused" });
  expect(await query("connection:request", { requested: [...SERVER_RESOURCES] })).toMatchObject({
    status: "ready",
    request: { scopes: ["openid"], parameters: {} },
    warning: expect.stringContaining("Jive gets a token for the Convex team that holds this organization's server"),
  });
});

test("connection.schema exposes the backend-host provider and server resource type", async () => {
  const providers = await t.query(makeFunctionReference<"query">("connection:schema"), {});
  expect(
    providers.map((entry: { readonly provider: string; readonly resourceTypes: ReadonlyArray<{ readonly name: string; readonly module: string }> }) => ({
      provider: entry.provider,
      resourceTypes: entry.resourceTypes.map(({ name, module }) => ({ name, module })),
    })),
  ).toEqual([
    {
      provider: "backend-host",
      resourceTypes: [
        { name: "server", module: "servers" },
      ],
    },
  ]);
});

describe("the account's status", () => {
  const status = async () => (await t.query(makeFunctionReference<"query">("connection:forOrganization"), { organization: "org-acme" }))[0].status;
  beforeEach(() => allow(acme, DEPLOYER.holder, [DEPLOY]));

  test("is expired once Convex refuses the token, until the person signs in again", async () => {
    expect(await status()).toEqual({ _tag: "Connected" });
    cloud.everyCall = () => Response.json({ code: "Unauthorized" }, { status: 401 });
    const answer = await issue();
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await status()).toEqual({ _tag: "SignInExpired" });
    cloud.everyCall = undefined;
    expect(await connect("acme")).toBe(acme);
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test.each([
    { name: "a missing permission", answer: () => Response.json({ code: "Forbidden" }, { status: 403 }) },
    { name: "a rate limit", answer: () => new Response(null, { status: 429 }) },
    { name: "an outage", answer: () => new Response(null, { status: 503 }) },
    { name: "an answer that isn't JSON", answer: () => new Response("<html></html>") },
  ])("stays connected after $name", async ({ answer }) => {
    cloud.everyCall = answer;
    expect(await issue()).toMatchObject({ status: "refused" });
    expect(await status()).toEqual({ _tag: "Connected" });
  });
});
