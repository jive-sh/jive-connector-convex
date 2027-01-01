import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Option, Schema, Struct } from "effect";
import { SERVER_RESOURCES } from "../src/component/credential";
import { blobOfCredential } from "../src/component/managedCredential";
import schema from "../src/component/schema";
import { REFUSALS } from "../src/component/signIn";
import {
  CLIENT_ID,
  DEVICE_CODE,
  OTHER_TEAM,
  TEAM,
  TOKEN,
  USER_CODE,
  VERIFICATION_URL,
  cloud,
  formsTo,
  issuedTokens,
  liveTokens,
  resetCloud,
  secrets,
  serveManagementApi,
} from "./fakeManagementApi";

/** The component's own functions on an in-memory Convex: the check in front of Convex's API, and that API's fake behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/deviceSignIn.ts": () => import("../src/component/deviceSignIn"),
  "/convex/servers.ts": () => import("../src/component/servers"),
  "/convex/usage.ts": () => import("../src/component/usage"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "CONVEX_MANAGEMENT_API_URL", "CONVEX_AUTH_URL", "CONVEX_CLOUD_URL"] as const;
const before = ENVIRONMENT.map((name) => ({ name, maybeValue: Option.fromUndefinedOr(process.env[name]) }));
type Args = Record<string, unknown>;

/** An object as it crosses to the component or back, where a field can be null, from its JSON. */
const wire = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
/** The first item, or a failure that says there is none. */
const first = <A>(list: ReadonlyArray<A>): A => Option.getOrThrow(Arr.head(list));

const JOB = { repository: { id: "r1", owner: "acme", name: "acme-organization" }, environment: "latest", step: "deploy", ...wire('{"idToken":null}') };
const DEPLOY = { resourceType: "server", instance: "acme", permission: "deploy" };
/** A credential the installing app writes from its own records: its own team token, which it never asks to be ended. */
const blobFor = (name: string, maybeServerUrl: Option.Option<string>) =>
  blobOfCredential({ teamToken: TOKEN, team: TEAM, serverName: name, maybeServerUrl, ownProject: "jive-server", endable: false });

let api: ReturnType<typeof serveManagementApi>;
let t: TestConvex<typeof schema>;
let acme: string;
let other: string;

const run = (name: string, args: Args) => t.action(makeFunctionReference<"action", Args, unknown>(name), args);
const mutate = (name: string, args: Args) => t.mutation(makeFunctionReference<"mutation", Args, unknown>(name), args);
const query = (name: string, args: Args) => t.query(makeFunctionReference<"query", Args, unknown>(name), args);
/** The id of the connection a sign-in answered with; throws for a refusal, naming it. */
const connectedAs = (answer: unknown): string =>
  Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer).connection;
const connect = async (name: string, reach: ReadonlyArray<string> = [name]) =>
  connectedAs(
    await run("connection:connect", {
      method: "convex-account",
      requested: [...SERVER_RESOURCES],
      organization: `org-${name}`,
      reach: [...reach],
      blob: blobFor(name, Option.some(`https://d-${name}.convex.cloud`)),
    }),
  );
const issue = (changes: Args = {}) => run("connection:issue", { connection: acme, organization: "org-acme", grant: DEPLOY, job: JOB, ...changes });
const connectionsOf = (organization: string) =>
  t.run(async (ctx) => (await ctx.db.query("connections").withIndex("by_creation_time").take(256)).filter((one) => one.organization === organization));

/** Another origin that reaches the same fake, so a request sent there would show in what the fake saw. */
const elsewhere = () => api.url.origin.replace("127.0.0.1", "localhost");

beforeAll(() => {
  api = serveManagementApi();
});
afterAll(async () => {
  await api.stop(true);
  for (const { name, maybeValue } of before)
    if (Option.isNone(maybeValue)) delete process.env[name];
    else process.env[name] = maybeValue.value;
});
beforeEach(async () => {
  resetCloud();
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  process.env["CONVEX_MANAGEMENT_API_URL"] = api.url.origin;
  process.env["CONVEX_AUTH_URL"] = api.url.origin;
  // The deployment the component runs on, as Convex names it to every function: acme's server.
  process.env["CONVEX_CLOUD_URL"] = "https://d-acme.convex.cloud";
  t = convexTest(schema, modules);
  acme = await connect("acme");
  other = await connect("other");
  cloud.seen = [];
});

const captureLogs = async (runCalls: () => Promise<void>) => {
  const written: Array<string> = [];
  const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
  const originals = methods.map((name) => ({ name, original: console[name] }));
  for (const name of methods)
    console[name] = (...args: Array<unknown>) => {
      written.push(args.map((one) => (typeof one === "string" ? one : `${JSON.stringify(one)} ${String(one)}`)).join(" "));
    };
  try {
    await runCalls();
  } finally {
    for (const { name, original } of originals) console[name] = original;
  }
  return written.join("\n");
};

describe("a deployment-key connection", () => {
  const deployKey = "d-acme|test-admin-key";
  const organization = "acme";
  const inputs = () => ({ "server-url": api.url.origin, "deploy-key": deployKey });
  const connectKey = (blob = JSON.stringify(inputs()), reach = [organization]) =>
    run("connection:connect", { organization, reach, method: "deployment-key", requested: [...SERVER_RESOURCES], blob });
  beforeEach(() => {
    cloud.maybeOverride = Option.some({ path: "/api/v1/list_environment_variables", answer: () => Response.json({ environmentVariables: {} }) });
  });

  test("publishes the direct option, stores the chosen method and serves just this organization's deployment", async () => {
    expect(await query("connection:options", {})).toMatchObject([
      { id: "convex-account", canonicalType: "team", signInHost: "dashboard.convex.dev", steps: [{ kind: "device-code" }, { kind: "done" }] },
      { id: "deployment-key", canonicalType: "deployment-key", inputs: [{ name: "server-url" }, { name: "deploy-key" }], steps: [{ kind: "done" }] },
    ]);
    expect(await query("connection:request", { method: "deployment-key", requested: [...SERVER_RESOURCES] })).toMatchObject({
      status: "ready",
      request: { scopes: [], parameters: {} },
      warning: expect.stringContaining("one Convex deployment"),
    });
    expect(await run("deviceSignIn:start", { method: "deployment-key", owner: "owner", organization, requested: [...SERVER_RESOURCES] })).toMatchObject({
      status: "refused",
    });
    const connection = connectedAs(await connectKey());
    const args = { connection, organization };
    const deploymentName = api.url.host;
    const accounts = await query("connection:forOrganization", { organization });
    expect(accounts).toMatchObject([
      { connection, method: "deployment-key", account: { id: deploymentName, name: organization }, resources: SERVER_RESOURCES, status: { _tag: "Connected" } },
    ]);
    expect(JSON.stringify([accounts, await connectionsOf(organization)])).not.toContain(deployKey);
    expect(await run("servers:resolve", { ...args, name: organization })).toEqual({ status: "resolved", immutableId: deploymentName });
    expect(deploymentName).not.toContain("/");
    expect(await run("servers:get", { ...args, id: organization })).toEqual({
      status: "found",
      resource: { id: organization, name: organization, url: api.url.origin, hosting: "selfHosted" },
    });
    expect(await run("servers:get", { ...args, id: deploymentName })).toEqual({
      status: "found",
      resource: { id: organization, name: organization, url: api.url.origin, hosting: "selfHosted" },
    });
    expect(await run("servers:get", { ...args, id: "127.0.0.1:9999" })).toEqual({ status: "missing" });
    expect(await run("servers:update", { ...args, id: deploymentName, changes: {} })).toEqual({
      status: "refused",
      reason: "a server has nothing to change",
    });
    expect(await run("servers:remove", { ...args, id: deploymentName })).toEqual({
      status: "personNeeded",
      reason: `deleting the server "${organization}" deletes everything it holds, so a person does it`,
      url: "https://dashboard.convex.dev",
    });
    expect(await run("servers:create", { ...args, spec: { name: organization, hosting: { kind: "managed", region: "aws-us-east-1" } } })).toEqual({
      status: "refused",
      reason: "a deployment-key connection manages only its own server; connect a Convex account to create new projects",
    });
    expect(await issue({ ...args, job: { ...JOB, step: "build" } })).toMatchObject({ status: "refused" });
    expect(await issue({ ...args, grant: { ...DEPLOY, permission: "administer" } })).toMatchObject({ status: "refused" });
    expect(await issue(args)).toEqual({ status: "issued", variables: { CONVEX_DEPLOY_KEY: deployKey }, ...wire('{"expiresAt":null}') });
    expect(await run("connection:disconnect", { organization, connection })).toEqual({ status: "disconnected" });
    expect(await issue(args)).toMatchObject({ status: "refused" });
    expect(cloud.seen.map(({ path }) => path)).toEqual(["/api/v1/list_environment_variables"]);
  });

  test("a production deployment key at a custom origin keeps the deployment name and organization distinct", async () => {
    const connection = connectedAs(await connectKey(JSON.stringify({ ...inputs(), "deploy-key": "prod:d-acme|test-deploy-key" })));
    expect(await query("connection:forOrganization", { organization })).toMatchObject([
      { connection, account: { id: "d-acme", name: organization }, method: "deployment-key" },
    ]);
    expect(await run("servers:resolve", { connection, organization, name: organization })).toEqual({ status: "resolved", immutableId: "d-acme" });
    expect(await run("servers:get", { connection, organization, id: organization })).toMatchObject({
      status: "found",
      resource: { id: organization, hosting: "managed", url: api.url.origin },
    });
    expect(await issue({ connection, organization })).toMatchObject({ status: "issued", variables: { CONVEX_DEPLOY_KEY: "prod:d-acme|test-deploy-key" } });
  });

  test("a full handoff lists only its own server and resolves/accepts deploymentName with wildcard reach", async () => {
    const connection = connectedAs(
      await connectKey(
        JSON.stringify({
          kind: "deployment-key",
          deployKey,
          serverName: organization,
          deploymentName: "d-acme",
          serverUrl: api.url.origin,
          hosting: "selfHosted",
        }),
        ["*"],
      ),
    );
    const args = { connection, organization };
    expect(await run("servers:resolve", { ...args, name: organization })).toEqual({ status: "resolved", immutableId: "d-acme" });
    expect(await run("servers:resolve", { ...args, name: "other" })).toEqual({ status: "not_found" });
    expect(await run("servers:list", { ...args, parent: {} })).toEqual({
      status: "listed",
      resources: [{ id: organization, name: organization, url: api.url.origin, hosting: "selfHosted" }],
    });
    expect(await run("servers:get", { ...args, id: "d-acme" })).toEqual({
      status: "found",
      resource: { id: organization, name: organization, url: api.url.origin, hosting: "selfHosted" },
    });
    expect(await run("servers:get", { ...args, id: "other" })).toEqual({ status: "missing" });
    expect(await issue({ ...args, grant: { ...DEPLOY, instance: "other" } })).toMatchObject({ status: "refused" });
    expect(await run("servers:update", { ...args, id: organization, changes: {} })).toMatchObject({ status: "refused" });
    expect(await run("servers:update", { ...args, id: "d-acme", changes: {} })).toEqual({
      status: "refused",
      reason: "a server has nothing to change",
    });
    expect(await run("servers:remove", { ...args, id: organization })).toMatchObject({ status: "personNeeded" });
    expect(await run("servers:remove", { ...args, id: "d-acme" })).toMatchObject({ status: "personNeeded" });
    expect(cloud.seen).toHaveLength(1);
  });

  test("refuses out-of-reach access by canonical name or opaque deploymentName", async () => {
    const connection = connectedAs(await connectKey(JSON.stringify(inputs()), ["other"]));
    const args = { connection, organization };
    const deploymentName = api.url.host;
    expect(await run("servers:resolve", { ...args, name: organization })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(await run("servers:get", { ...args, id: deploymentName })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(await run("servers:update", { ...args, id: deploymentName, changes: {} })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(await run("servers:remove", { ...args, id: deploymentName })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(await issue(args)).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
  });

  test("a rejected key is neither stored nor quoted", async () => {
    cloud.maybeOverride = Option.some({ path: "/api/v1/list_environment_variables", answer: () => Response.json({ message: deployKey }, { status: 401 }) });
    const written = await captureLogs(async () => {
      const answer = await connectKey();
      expect(answer).toEqual({ status: "refused", reason: `connecting failed: ${REFUSALS.deploymentKeyRefused}` });
      expect(JSON.stringify(answer)).not.toContain(deployKey);
    });
    expect(written).not.toContain(deployKey);
    expect(await connectionsOf(organization)).toEqual([]);
  });

  test("usage goes only to the connected deployment and exposes no key or team", async () => {
    const connection = connectedAs(await connectKey());
    cloud.maybeOverride = Option.some({
      path: "/api/v1/get_current_usage",
      answer: () => Response.json({ seedStatus: "complete", metrics: { calls: { unit: "calls", usage: { current_month: 5 } } } }),
    });
    const read = () => run("usage:teamUsage", { organization, connection });
    const answer = await read();
    expect(answer).toEqual({
      status: "measured",
      sampledAt: expect.any(Number),
      deployments: [
        {
          deployment: api.url.host,
          project: organization,
          organization,
          environment: "unknown",
          deploymentUrl: api.url.origin,
          usage: { status: "measured", seedStatus: "complete", metrics: [{ metric: "calls", unit: "calls", currentMonth: 5 }] },
        },
      ],
    });
    expect(cloud.seen.map(({ path }) => path)).toEqual(["/api/v1/list_environment_variables", "/api/v1/get_current_usage"]);
    expect(cloud.seen.every(({ maybeAuthorization }) => Option.contains(maybeAuthorization, `Convex ${deployKey}`))).toBe(true);
    cloud.maybeOverride = Option.some({ path: "/api/v1/get_current_usage", answer: () => Response.json({ seedStatus: deployKey, metrics: {} }) });
    const reflected = await read();
    expect(reflected).toMatchObject({ status: "refused" });
    expect(JSON.stringify(reflected)).not.toContain(deployKey);
  });
});

describe("a deploy job", () => {
  test("gets a key for its organization's server, and the token is in nothing it gets", async () => {
    const answer = await issue();
    expect(answer).toMatchObject({ status: "issued", variables: { CONVEX_DEPLOY_KEY: "prod:d-acme|key-1" } });
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
  });

  test("of another organization is refused with this organization's connection, and with its own can't name this server", async () => {
    expect(await issue({ organization: "org-other" })).toMatchObject({ status: "refused" });
    expect(await issue({ connection: other, organization: "org-other" })).toMatchObject({ status: "refused" });
    expect(cloud.deployKeys).toEqual([]);
  });

  test("refuses wildcard, out-of-reach, Jive's own server, and invalid server instances", async () => {
    for (const instance of ["*", "other", "jive-server", "acme/other", "acme%2fother", "acme ", "../acme", ""])
      expect(await issue({ grant: { ...DEPLOY, instance } })).toMatchObject({ status: "refused" });
    expect(await issue()).toMatchObject({ status: "issued" });
    expect(cloud.deployKeys.map(({ deployment }) => deployment)).toEqual(["d-acme"]);
  });

  test("is refused when the server is outside the connection's reach", async () => {
    const narrow = await connect("acme", ["other"]);
    expect(await issue({ connection: narrow, organization: "org-acme" })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(cloud.deployKeys).toEqual([]);
  });

  test("gets a key only for the deploy permission and deploy job step", async () => {
    for (const step of ["build", "context"]) expect(await issue({ job: { ...JOB, step } })).toMatchObject({ status: "refused" });
    expect(await issue({ grant: { ...DEPLOY, permission: "administer" } })).toMatchObject({ status: "refused" });
    expect(await issue({ grant: { ...DEPLOY, resourceType: "project" } })).toMatchObject({ status: "refused" });
    expect(cloud.deployKeys).toEqual([]);
  });
});

describe("resolve, immutable deploymentName IDs, and clearGrants", () => {
  test("resolves canonical server name to deploymentName and accepts deploymentName on reads and writes", async () => {
    expect(await run("servers:resolve", { connection: acme, organization: "org-acme", name: "acme" })).toEqual({
      status: "resolved",
      immutableId: "d-acme",
    });
    expect(await run("servers:resolve", { connection: acme, organization: "org-other", name: "acme" })).toEqual({
      status: "refused",
      reason: "the connection doesn't exist",
    });
    expect(await run("servers:resolve", { connection: acme, organization: "org-acme", name: "other" })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "other"',
    });

    const broad = await connect("acme", ["*"]);
    const args = { connection: broad, organization: "org-acme" };
    expect(await run("servers:resolve", { ...args, name: "acme" })).toEqual({ status: "resolved", immutableId: "d-acme" });
    expect(await run("servers:resolve", { ...args, name: "other" })).toEqual({ status: "not_found" });
    expect(await run("servers:resolve", { ...args, name: "jive-server" })).toEqual({ status: "not_found" });
    expect(await run("servers:get", { ...args, id: "d-acme" })).toEqual({
      status: "found",
      resource: { id: "acme", name: "acme", url: "https://d-acme.convex.cloud", hosting: "managed" },
    });
    expect(await run("servers:update", { ...args, id: "d-acme", changes: {} })).toEqual({
      status: "refused",
      reason: "a server has nothing to change",
    });
    expect(await run("servers:remove", { ...args, id: "d-acme" })).toEqual({
      status: "personNeeded",
      reason: 'deleting the server "acme" deletes everything it holds, so a person does it',
      url: "https://dashboard.convex.dev",
    });
    expect(await run("servers:get", { ...args, id: "d-other" })).toEqual({ status: "missing" });
    expect(await run("servers:update", { ...args, id: "d-other", changes: {} })).toEqual({ status: "missing" });
    expect(await run("servers:remove", { ...args, id: "d-other" })).toEqual({ status: "missing" });
    cloud.projects = cloud.projects.filter(({ slug }) => slug !== "acme");
    expect(await run("servers:resolve", { ...args, name: "acme" })).toEqual({ status: "not_found" });
  });

  test("refuses out-of-reach server operations on a Convex account connection", async () => {
    const narrow = await connect("acme", ["other"]);
    const args = { connection: narrow, organization: "org-acme" };
    expect(await run("servers:resolve", { ...args, name: "acme" })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(await run("servers:get", { ...args, id: "acme" })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(await run("servers:update", { ...args, id: "acme", changes: {} })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(await run("servers:remove", { ...args, id: "acme" })).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
  });

  test("clearGrants drains legacy rows from the deprecated grants table in bounded batches", async () => {
    expect(await mutate("connection:clearGrants", {})).toEqual({ deleted: 0, done: true });
    await t.run(async (ctx) => {
      const stored = await ctx.db.query("connections").withIndex("by_creation_time").take(256);
      const connectionId = first(stored)._id;
      for (const index of Arr.range(1, 3)) {
        await ctx.db.insert("grants", {
          connection: connectionId,
          holder: `repository:holder-${index}`,
          organization: "org-acme",
          resourceType: "server",
          instance: "acme",
          permission: "deploy",
          names: "resource",
        });
      }
    });
    expect(await mutate("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 2, done: false });
    expect(await mutate("connection:clearGrants", { limit: 2 })).toEqual({ deleted: 1, done: true });
    expect(await t.run((ctx) => ctx.db.query("grants").withIndex("by_creation_time").take(256))).toEqual([]);
    expect(await mutate("connection:clearGrants", {})).toEqual({ deleted: 0, done: true });
  });
});

describe("the team token", () => {
  test("is sealed at rest, and in no function's answer", async () => {
    const stored = await t.run(async (ctx) => await ctx.db.query("connections").withIndex("by_creation_time").take(256));
    expect(stored).toHaveLength(2);
    expect(JSON.stringify(stored)).not.toContain(TOKEN);
    expect(JSON.stringify(await query("connection:status", { connection: acme, organization: "org-acme" }))).not.toContain(TOKEN);
  });

  test("is replaced by connecting again, which ends nothing at Convex", async () => {
    const writes = cloud.writes;
    expect(await connect("acme")).toBe(acme);
    expect(cloud.writes).toBe(writes);
    expect(await issue()).toMatchObject({ status: "issued" });
  });

  test("an installing app wrote outlives a disconnect, since every organization's connection seals the same one", async () => {
    expect(await run("connection:disconnect", { connection: acme, organization: "org-acme" })).toMatchObject({ status: "disconnected" });
    expect(cloud.live.has(TOKEN)).toBe(true);
    expect(cloud.seen.filter(({ path }) => path.endsWith("/delete_access_token"))).toEqual([]);
    expect(await issue({ connection: other, organization: "org-other", grant: { ...DEPLOY, instance: "other" } })).toMatchObject({ status: "issued" });
    expect(await issue()).toMatchObject({ status: "refused" });
  });

  test("is not stored without a usable CONNECTION_KEY", async () => {
    process.env["CONNECTION_KEY"] = "";
    expect(
      await run("connection:connect", {
        method: "convex-account",
        requested: [...SERVER_RESOURCES],
        organization: "org-new",
        reach: ["new"],
        blob: blobFor("new", Option.none()),
      }),
    ).toMatchObject({ status: "refused" });
  });

  test("is sent only over HTTPS or to 127.0.0.1", async () => {
    // The fake answers at this address too, so only the check on the address can refuse it.
    process.env["CONVEX_MANAGEMENT_API_URL"] = elsewhere();
    const answer = await issue();
    expect(answer).toMatchObject({ status: "refused" });
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
    expect(cloud.deployKeys).toEqual([]);
  });
});

test("an organization's owner may create its server, and only its own", async () => {
  const organization = "org-fresh";
  const connection = connectedAs(
    await run("connection:connect", {
      method: "convex-account",
      requested: [...SERVER_RESOURCES],
      organization,
      reach: ["fresh"],
      blob: blobFor("fresh", Option.none()),
    }),
  );
  const create = (name: string) => run("servers:create", { connection, organization, spec: { name, hosting: { kind: "managed", region: "aws-us-east-1" } } });
  for (const name of ["other", "jive-server", "FRESH"]) expect(await create(name)).toMatchObject({ status: "refused" });
  expect(cloud.writes).toBe(0);
  expect(await create("fresh")).toMatchObject({ status: "ready", resource: { id: "fresh", url: "https://d-fresh.convex.cloud" } });
});

describe("the Convex CLI's device sign-in", () => {
  const OWNER = "owner";
  const answering = (path: string, answer: () => Response) => {
    cloud.maybeOverride = Option.some({ path, answer });
  };
  /** What an organization's server hands poll: its organization, reaching the GitHub owner of its repositories. */
  const usesOf = (organization: string) => [{ organization, reach: [`${organization}-github-owner`] }];
  const start = (organization = "acme") =>
    run("deviceSignIn:start", { method: "convex-account", owner: OWNER, organization, requested: [...SERVER_RESOURCES] });
  /** The id of a sign-in that started; throws for a refusal, naming it. */
  const startedAs = (answer: unknown) =>
    Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("started"), requestId: Schema.String }))(answer).requestId;
  const connectionOf = (answer: unknown) =>
    Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connectionId: Schema.String }))(answer).connectionId;
  const poll = (requestId: string, organization = "acme") => run("deviceSignIn:poll", { owner: OWNER, requestId, organization, uses: usesOf(organization) });
  const permitPoll = () =>
    t.run(async ({ db }) => {
      const { _id, state } = Option.getOrThrow(
        Option.fromNullOr(
          await db
            .query("deviceSignIns")
            .withIndex("by_owner", (q) => q.eq("owner", OWNER))
            .unique(),
        ),
      );
      if (state.status !== "waiting") throw new Error("Expected a waiting sign-in");
      await db.patch(_id, { state: { ...state, pollAt: Date.now() - 1 } });
    });
  /** A sign-in the person approves at once. */
  const signIn = async (organization = "acme") => {
    const requestId = startedAs(await start(organization));
    await permitPoll();
    cloud.device = "approved";
    return await poll(requestId, organization);
  };
  const refusedFor = (code: keyof typeof REFUSALS) => ({ status: "refused", reason: `connecting failed: ${REFUSALS[code]}` });
  const minted = () => liveTokens("team").filter(({ secret }) => secret !== TOKEN);
  const callsTo = (ending: string) => cloud.seen.filter(({ path }) => path.endsWith(ending));

  test("shows Convex's page and code, keeps the device code sealed, and once approved seals a team token and deletes the personal one", async () => {
    const begun = await start();
    expect(begun).toMatchObject({
      status: "started",
      userCode: USER_CODE,
      verificationUrl: VERIFICATION_URL,
      verificationUrlComplete: `${VERIFICATION_URL}?user_code=${USER_CODE}`,
      pollAfterMs: 5000,
    });
    expect(formsTo("/oauth2/device_authorization")).toEqual([{ client_id: CLIENT_ID, scope: "openid" }]);
    const requestId = startedAs(begun);
    expect(JSON.stringify(begun)).not.toContain(DEVICE_CODE);
    expect(JSON.stringify(await t.run(({ db }) => db.query("deviceSignIns").withIndex("by_creation_time").take(256)))).not.toContain(DEVICE_CODE);

    expect(await poll(requestId)).toMatchObject({ status: "pending" });
    expect(formsTo("/oauth2/token")).toEqual([]);
    await permitPoll();
    expect(await poll(requestId)).toEqual({ status: "pending", pollAfterMs: 5000 });
    await permitPoll();
    cloud.device = "slow_down";
    expect(await poll(requestId)).toEqual({ status: "pending", pollAfterMs: 10000 });
    expect(formsTo("/oauth2/token")).toEqual(
      [1, 2].map(() => ({ client_id: CLIENT_ID, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: DEVICE_CODE })),
    );
    expect(issuedTokens("personal")).toEqual([]);

    await permitPoll();
    cloud.device = "approved";
    const signedInAt = Date.now();
    const connected = await poll(requestId);
    expect(connected).toMatchObject({ status: "connected", account: `Convex team ${TEAM}` });
    expect(await poll(requestId)).toEqual(connected);

    // The device's token made one personal token, which made one team token with no expiry, and was then deleted.
    const device = first(issuedTokens("device"));
    const personal = first(issuedTokens("personal"));
    const personalEndsAt = Option.getOrThrow(personal.maybeExpiresAt);
    expect(issuedTokens("personal")).toHaveLength(1);
    expect(liveTokens("personal")).toEqual([]);
    expect(personalEndsAt).toBeGreaterThanOrEqual(signedInAt + 35 * 60 * 1000);
    expect(personalEndsAt).toBeLessThanOrEqual(Date.now() + 35 * 60 * 1000);
    expect(minted()).toEqual([
      expect.objectContaining({ maybeTeam: Option.some(TEAM), maybeExpiresAt: Option.none(), name: expect.stringMatching(/^jive-acme-/) }),
    ]);
    expect(callsTo("/create_personal_access_token").map(({ maybeAuthorization }) => maybeAuthorization)).toEqual([Option.some(`Bearer ${device.secret}`)]);
    expect(callsTo("/create_access_token").map(({ maybeAuthorization, body }) => ({ maybeAuthorization, body: wire(body) }))).toEqual([
      { maybeAuthorization: Option.some(`Bearer ${personal.secret}`), body: { name: first(minted()).name } },
    ]);
    expect(callsTo("/delete_personal_access_token").map(({ maybeAuthorization, body }) => ({ maybeAuthorization, body: wire(body) }))).toEqual([
      { maybeAuthorization: Option.some(`Bearer ${personal.secret}`), body: { id: personal.secret } },
    ]);

    // The connection is the organization's, reaches its one server, and holds no token where it can be read.
    const connection = connectionOf(connected);
    expect(first(await connectionsOf("acme"))).toMatchObject({
      _id: connection,
      method: "convex-account",
      reach: ["acme"],
      account: { id: String(TEAM), name: `Convex team ${TEAM}` },
      resources: SERVER_RESOURCES,
      refreshable: false,
      ...wire('{"expiresAt":null}'),
    });
    for (const secret of secrets()) {
      expect(
        JSON.stringify(
          await t.run(async (ctx) => ({
            connections: await ctx.db.query("connections").withIndex("by_creation_time").take(256),
            signIns: await ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256),
          })),
        ),
      ).not.toContain(secret);
      expect(JSON.stringify(connected)).not.toContain(secret);
    }

    // Its team token serves a deploy job as before: the key is made with that token, for acme's deployment.
    expect(await issue({ connection, organization: "acme" })).toMatchObject({ status: "issued", variables: { CONVEX_DEPLOY_KEY: "prod:d-acme|key-1" } });
    expect(callsTo("/create_deploy_key").map(({ maybeAuthorization }) => maybeAuthorization)).toEqual([Option.some(`Bearer ${first(minted()).secret}`)]);
    expect(cloud.projects.map(({ slug }) => slug)).toEqual(["jive-server", "acme", "other", "elsewhere"]);
  });

  test("refuses a server whose deployment is in another team than the organization's project, and deletes every token it made", async () => {
    process.env["CONVEX_CLOUD_URL"] = "https://d-elsewhere.convex.cloud";
    expect(await signIn()).toEqual(refusedFor("notTheServersTeam"));
    expect(
      issuedTokens("team")
        .filter(({ secret }) => secret !== TOKEN)
        .map(({ maybeTeam }) => maybeTeam),
    ).toEqual([Option.some(OTHER_TEAM)]);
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
    cloud.maybeFailing = Option.some("create_access_token");
    expect(await signIn()).toEqual(refusedFor("noTeamToken"));
    expect(minted()).toEqual([]);
    expect(issuedTokens("personal")).toHaveLength(1);
    expect(liveTokens("personal")).toEqual([]);
    expect(await connectionsOf("acme")).toEqual([]);
  });

  test("ends the sign-in and deletes the team token when Convex won't delete the personal one", async () => {
    cloud.maybeFailing = Option.some("delete_personal_access_token");
    expect(await signIn()).toEqual(refusedFor("personalTokenKept"));
    expect(issuedTokens("team").filter(({ secret }) => secret !== TOKEN)).toHaveLength(1);
    expect(minted()).toEqual([]);
    expect(liveTokens("personal")).toEqual([expect.objectContaining({ maybeExpiresAt: Option.some(expect.any(Number)) })]);
    expect(await connectionsOf("acme")).toEqual([]);
  });

  test.each([
    { convexAnswer: "access_denied", expected: { status: "denied", reason: REFUSALS.denied } },
    { convexAnswer: "expired_token", expected: { status: "expired" } },
  ] as const)("reports Convex's $convexAnswer as $expected.status, and makes no token", async ({ convexAnswer, expected }) => {
    const requestId = startedAs(await start());
    await permitPoll();
    cloud.device = convexAnswer;
    expect(await poll(requestId)).toEqual(expected);
    expect(await poll(requestId)).toEqual(expected);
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
    const connection = connectionOf(await signIn());
    const earlier = first(minted());
    expect(connectionOf(await signIn())).toBe(connection);
    expect(minted()).toEqual([expect.objectContaining({ maybeTeam: Option.some(TEAM) })]);
    expect(first(minted()).secret).not.toBe(earlier.secret);
    expect(await run("connection:disconnect", { connection, organization: "acme" })).toEqual({ status: "disconnected" });
    expect(minted()).toEqual([]);
    expect(liveTokens("personal")).toEqual([]);
    expect(await connectionsOf("acme")).toEqual([]);
  });

  test("keeps the connection when Convex won't delete its team token, so disconnecting can be tried again", async () => {
    await signIn();
    const stored = first(await connectionsOf("acme"));
    cloud.maybeFailing = Option.some("delete_access_token");
    expect(await run("connection:disconnect", { connection: stored._id, organization: "acme" })).toMatchObject({ status: "refused" });
    expect(await connectionsOf("acme")).toHaveLength(1);
    cloud.maybeFailing = Option.none();
    expect(await run("connection:disconnect", { connection: stored._id, organization: "acme" })).toEqual({ status: "disconnected" });
    expect(minted()).toEqual([]);
  });

  test("refuses a page that isn't on Convex's sign-in server", async () => {
    cloud.verificationUrl = "https://auth.example.test/activate";
    expect(await start()).toMatchObject({ status: "refused" });
    expect(await t.run(({ db }) => db.query("deviceSignIns").withIndex("by_creation_time").take(256))).toEqual([]);
  });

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

  test.each([
    {
      name: "with another status than 200",
      answer: () =>
        Response.json(
          {
            issuer: api.url.origin,
            device_authorization_endpoint: `${api.url.origin}/oauth2/device_authorization`,
            token_endpoint: `${api.url.origin}/oauth2/token`,
          },
          { status: 203 },
        ),
    },
    { name: "with no endpoints", answer: () => Response.json({ issuer: api.url.origin }) },
    { name: "with no JSON", answer: () => new Response("<html></html>") },
  ])("refuses a discovery document answered $name", async ({ answer }) => {
    answering("/.well-known/openid-configuration", answer);
    expect(await start()).toMatchObject({ status: "refused" });
    expect(cloud.seen).toHaveLength(1);
  });

  const GRANT = { device_code: DEVICE_CODE, user_code: USER_CODE, verification_uri: VERIFICATION_URL, expires_in: 900, interval: 5 };
  const TO_DEVICE = "/oauth2/device_authorization";
  test.each([
    { name: "a device code no form can carry", grant: { ...GRANT, device_code: "a code" } },
    { name: "a code nobody can type", grant: { ...GRANT, user_code: "AB CD" } },
    { name: "an interval of nothing", grant: { ...GRANT, interval: 0 } },
    { name: "an interval over fifteen minutes", grant: { ...GRANT, interval: 901 } },
    { name: "part of a second between polls", grant: { ...GRANT, interval: 1.5 } },
    { name: "no time to approve", grant: { ...GRANT, expires_in: 0 } },
    { name: "over half an hour to approve", grant: { ...GRANT, expires_in: 1801 } },
    { name: "no device code", grant: Struct.omit(GRANT, ["device_code"]) },
  ])("refuses a device sign-in with $name, and keeps none of it", async ({ grant }) => {
    answering(TO_DEVICE, () => Response.json(grant));
    expect(await start()).toMatchObject({ status: "refused" });
    expect(await t.run(({ db }) => db.query("deviceSignIns").withIndex("by_creation_time").take(256))).toEqual([]);
  });

  test("refuses a device sign-in with another status than 200", async () => {
    answering(TO_DEVICE, () => Response.json(GRANT, { status: 202 }));
    expect(await start()).toMatchObject({ status: "refused" });
  });

  test("polls every five seconds, on the page without its code, when Convex says no more", async () => {
    answering(TO_DEVICE, () => Response.json(Struct.omit(GRANT, ["interval"])));
    const begun = await start();
    expect(begun).toMatchObject({ status: "started", verificationUrl: VERIFICATION_URL, pollAfterMs: 5000 });
    expect(begun).not.toHaveProperty("verificationUrlComplete");
  });

  test.each([
    { name: "an error RFC 8628 doesn't name", answer: () => Response.json({ error: "server_error" }, { status: 400 }), code: "signInRefused" },
    { name: "an error beside a token", answer: () => Response.json({ error: "invalid_grant", access_token: "leaked" }), code: "signInRefused" },
    {
      name: "a token with another status than 200",
      answer: () => Response.json({ access_token: "leaked", token_type: "Bearer" }, { status: 202 }),
      code: "signInRefused",
    },
    { name: "an empty token", answer: () => Response.json({ access_token: "", token_type: "Bearer" }), code: "convexUnusable" },
    { name: "no token", answer: () => Response.json({ token_type: "Bearer" }), code: "convexUnusable" },
    { name: "a token that is no bearer token", answer: () => Response.json({ access_token: "leaked", token_type: "mac" }), code: "convexUnusable" },
    { name: "no JSON", answer: () => new Response("<html></html>"), code: "convexUnusable" },
  ] as const)("refuses the sign-in when Convex answers the device code with $name", async ({ answer, code }) => {
    answering("/oauth2/token", answer);
    expect(await signIn()).toEqual(refusedFor(code));
    expect(cloud.issued).toEqual([]);
    expect(cloud.seen.filter(({ path }) => path.includes("access_token"))).toEqual([]);
  });

  test.each(["Bearer", "bearer"])("takes a device's token of the type %s", async (token_type) => {
    cloud.live.set("device-token", { secret: "device-token", kind: "device", name: "a device's", maybeTeam: Option.none(), maybeExpiresAt: Option.none() });
    answering("/oauth2/token", () => Response.json({ access_token: "device-token", token_type }));
    expect(await signIn()).toMatchObject({ status: "connected" });
  });

  test("takes a device's token of no named type", async () => {
    cloud.live.set("device-token", { secret: "device-token", kind: "device", name: "a device's", maybeTeam: Option.none(), maybeExpiresAt: Option.none() });
    answering("/oauth2/token", () => Response.json({ access_token: "device-token" }));
    expect(await signIn()).toMatchObject({ status: "connected" });
  });

  test("refuses a server Convex forbids the account to see, and deletes the personal token", async () => {
    answering("/deployments/d-acme", () => Response.json({ code: "Forbidden" }, { status: 403 }));
    expect(await signIn()).toEqual(refusedFor("serverUnseen"));
    expect(liveTokens("personal")).toEqual([]);
  });

  test.each([
    { name: "personal", path: "/create_personal_access_token", code: "signInRefused" },
    { name: "team", path: "/create_access_token", code: "noTeamToken" },
  ] as const)("refuses an empty $name token", async ({ path, code }) => {
    answering(path, () => Response.json({ accessToken: "" }));
    expect(await signIn()).toEqual(refusedFor(code));
    expect(liveTokens("personal")).toEqual([]);
    expect(await connectionsOf("acme")).toEqual([]);
  });

  test("sends a device code only over HTTPS or to 127.0.0.1", async () => {
    // The fake answers at this address too, so only the check on the address can refuse it.
    process.env["CONVEX_AUTH_URL"] = elsewhere();
    expect(await start()).toMatchObject({ status: "refused" });
    expect(cloud.seen).toEqual([]);
  });

  test("writes no token, code or device token to the logs, through a sign-in, a refused one and a disconnect", async () => {
    const written = await captureLogs(async () => {
      const connection = connectionOf(await signIn());
      cloud.maybeFailing = Option.some("create_access_token");
      await signIn("other");
      cloud.maybeFailing = Option.none();
      await run("connection:disconnect", { connection, organization: "acme" });
    });
    expect(issuedTokens("personal")).toHaveLength(2);
    for (const secret of secrets()) expect(written).not.toContain(secret);
  });
});

test("the server is the only resource type and a legacy connection still serves it", async () => {
  await t.run(async (ctx) => {
    const rows = await ctx.db.query("connections").withIndex("by_creation_time").take(256);
    for (const row of rows) await ctx.db.replace(row._id, Struct.omit(row, ["resources", "method"]));
  });
  expect(await query("connection:schema", {})).toMatchObject([
    { provider: SERVER_RESOURCES[0].provider, resourceTypes: [{ name: SERVER_RESOURCES[0].resourceType, permissions: ["deploy", "administer"] }] },
  ]);
  expect(await query("connection:forOrganization", { organization: "org-acme" })).toMatchObject([
    { connection: acme, method: "convex-account", resources: SERVER_RESOURCES },
  ]);
  expect(await query("connection:request", { method: "convex-account", requested: [] })).toMatchObject({ status: "refused" });
  expect(await query("connection:request", { method: "convex-account", requested: [...SERVER_RESOURCES] })).toMatchObject({
    status: "ready",
    request: { scopes: ["openid"], parameters: {} },
    warning: expect.stringContaining("Jive gets a token for the Convex team that holds this organization's server"),
  });
});

test("connection.schema exposes the backend-host provider and server resource type", async () => {
  expect(await query("connection:schema", {})).toEqual([
    expect.objectContaining({
      provider: "backend-host",
      resourceTypes: [
        expect.objectContaining({
          name: "server",
          module: "servers",
          permissionCapabilities: {
            deploy: ["Read server details", "Obtain short-lived deploy credentials for a server"],
            administer: ["Create managed or self-hosted servers", "List servers on the host", "Update and remove servers"],
          },
        }),
      ],
    }),
  ]);
});

test("connection.setupSteps returns an empty list and connection.options exposes canonicalType and signInHost", async () => {
  expect(await query("connection:setupSteps", {})).toEqual([]);
  expect(await query("connection:options", {})).toEqual([
    {
      id: "convex-account",
      label: "Convex account",
      description: "Sign in with your Convex account via device authorization (OAuth)",
      canonicalType: "team",
      signInHost: "dashboard.convex.dev",
      inputs: [],
      steps: [{ kind: "device-code" }, { kind: "done" }],
    },
    {
      id: "deployment-key",
      label: "Deployment key",
      description: "Connect directly to one Convex deployment using its deploy key or admin key",
      canonicalType: "deployment-key",
      inputs: [
        { name: "server-url", input: { _tag: "FreeText" } },
        { name: "deploy-key", input: { _tag: "FreeText" } },
      ],
      steps: [{ kind: "done" }],
    },
  ]);
});

describe("the account's status", () => {
  const Accounts = Schema.Array(Schema.Struct({ status: Schema.Unknown }));
  const status = async () => first(Schema.decodeUnknownSync(Accounts)(await query("connection:forOrganization", { organization: "org-acme" }))).status;

  test("is expired once Convex refuses the token, until the person signs in again", async () => {
    expect(await status()).toEqual({ _tag: "Connected" });
    cloud.maybeEveryCall = Option.some(() => Response.json({ code: "Unauthorized" }, { status: 401 }));
    const answer = await issue();
    expect(answer).toMatchObject({ status: "refused", reason: expect.stringContaining("sign in again") });
    expect(await status()).toEqual({ _tag: "SignInExpired" });
    cloud.maybeEveryCall = Option.none();
    expect(await connect("acme")).toBe(acme);
    expect(await status()).toEqual({ _tag: "Connected" });
  });

  test.each([
    { name: "a missing permission", answer: () => Response.json({ code: "Forbidden" }, { status: 403 }) },
    { name: "a rate limit", answer: () => new Response("", { status: 429 }) },
    { name: "an outage", answer: () => new Response("", { status: 503 }) },
    { name: "an answer that isn't JSON", answer: () => new Response("<html></html>") },
  ])("stays connected after $name", async ({ answer }) => {
    cloud.maybeEveryCall = Option.some(answer);
    expect(await issue()).toMatchObject({ status: "refused" });
    expect(await status()).toEqual({ _tag: "Connected" });
  });
});

describe("team deployment usage", () => {
  test("reads current-month usage across all cloud deployments in the connected team and isolates per-deployment failures", async () => {
    cloud.deployments = cloud.deployments.map((deployment) =>
      deployment.kind === "cloud" ? { ...deployment, maybeDeploymentUrl: Option.some(`${api.url.origin}/deployment/${deployment.name}`) } : deployment,
    );
    cloud.usageByDeployment.set("d-acme", {
      seedStatus: "complete",
      metrics: {
        databaseIoGb: { unit: "GB", usage: { current_month: 12.5 } },
        functionCalls: { unit: "calls", usage: { current_month: 1_500_000 } },
        dataEgressGb: { unit: "GB", usage: { current_month: 3.2 } },
      },
    });
    cloud.usageByDeployment.set("d-jive-server", {
      seedStatus: "complete",
      metrics: {
        databaseIoGb: { unit: "GB", usage: { current_month: 4.1 } },
      },
    });
    cloud.failingUsageDeployments.add("d-other");

    const answer = await run("usage:teamUsage", { connection: acme, organization: "org-acme" });
    expect(answer).toMatchObject({
      status: "measured",
      team: TEAM,
      sampledAt: expect.any(Number),
      deployments: [
        {
          deployment: "d-jive-server",
          project: "jive-server",
          organization: "org-acme",
          environment: "prod",
          usage: {
            status: "measured",
            seedStatus: "complete",
            metrics: [{ metric: "databaseIoGb", unit: "GB", currentMonth: 4.1 }],
          },
        },
        {
          deployment: "d-acme",
          project: "acme",
          organization: "acme",
          environment: "prod",
          usage: {
            status: "measured",
            seedStatus: "complete",
            metrics: [
              { metric: "databaseIoGb", unit: "GB", currentMonth: 12.5 },
              { metric: "dataEgressGb", unit: "GB", currentMonth: 3.2 },
              { metric: "functionCalls", unit: "calls", currentMonth: 1_500_000 },
            ],
          },
        },
        {
          deployment: "d-other",
          project: "other",
          organization: "other",
          environment: "prod",
          usage: { status: "unavailable", reason: expect.stringContaining("HTTP 503") },
        },
      ],
    });
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
  });

  test("refuses another organization's connection and marks SignInExpired on HTTP 401", async () => {
    expect(await run("usage:teamUsage", { connection: acme, organization: "org-other" })).toEqual({
      status: "refused",
      reason: "that connection does not exist for this organization",
    });

    cloud.maybeEveryCall = Option.some(() => Response.json({ code: "Unauthorized" }, { status: 401 }));
    expect(await run("usage:teamUsage", { connection: acme, organization: "org-acme" })).toEqual({
      status: "refused",
      reason: "Convex no longer accepts this sign-in; sign in again.",
    });
    const Accounts = Schema.Array(Schema.Struct({ status: Schema.Unknown }));
    const accountStatus = first(Schema.decodeUnknownSync(Accounts)(await query("connection:forOrganization", { organization: "org-acme" }))).status;
    expect(accountStatus).toEqual({ _tag: "SignInExpired" });
  });
});
