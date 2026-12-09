import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Option } from "effect";
import { SERVER_RESOURCES } from "../src/component/credential";
import { blobOfCredential } from "../src/component/managedCredential";
import schema from "../src/component/schema";
import { TEAM, TOKEN, cloud, resetCloud, serveManagementApi } from "./fakeManagementApi";

/** The component's own functions on an in-memory Convex: the check in front of Convex's API, and that API's fake behind it. */

const modules = {
  "/convex/_generated/api.js": async () => ({}),
  "/convex/connection.ts": () => import("../src/component/connection"),
  "/convex/servers.ts": () => import("../src/component/servers"),
};
const ENVIRONMENT = ["CONNECTION_KEY", "CONVEX_MANAGEMENT_API_URL", "CONVEX_OAUTH_CLIENT_ID", "CONVEX_OAUTH_CLIENT_SECRET", "CONVEX_OAUTH_REDIRECT_URI"] as const;
const before = new Map(ENVIRONMENT.map((name) => [name, process.env[name]]));

const DEPLOYER = { holder: "repository:r1", organization: "org-acme" };
const JOB = { repository: { id: "r1", owner: "acme", name: "acme-organization" }, environment: "latest", step: "deploy", idToken: null };
const DEPLOY = { resourceType: "server", instance: "acme", permission: "deploy" };
const blobFor = (name: string, url: string | null) =>
  blobOfCredential({ teamToken: TOKEN, team: TEAM, serverName: name, maybeServerUrl: Option.fromNullOr(url), ownProject: "jive-server" });

let api: ReturnType<typeof serveManagementApi>;
let t: TestConvex<typeof schema>;
let acme: string;
let other: string;

const run = (name: string, args: Record<string, unknown>) => t.action(makeFunctionReference<"action">(name), args);
const connect = async (name: string) => {
  const answer = await run("connection:connect", { requested: [...SERVER_RESOURCES], organization: `org-${name}`, reach: [name], blob: blobFor(name, `https://${name}.convex.cloud`) });
  if (answer.status !== "connected") throw new Error(JSON.stringify(answer));
  return answer.connection as string;
};
/** What the server grants, on the connection it knows is this organization's. */
const allow = (connection: string, holder: string, grants: ReadonlyArray<typeof DEPLOY & { readonly immutableId?: string }>, organization = organizationOf(connection)) =>
  t.mutation(makeFunctionReference<"mutation">("connection:allow"), { connection, organization, holder, grants: [...grants] });
const organizationOf = (connection: string) => connection === acme ? "org-acme" : connection === other ? "org-other" : "org-fresh";
const issue = (input: { readonly connection?: string; readonly caller?: typeof DEPLOYER; readonly grant?: typeof DEPLOY; readonly job?: Partial<typeof JOB> } = {}) =>
  run("connection:issue", { connection: input.connection ?? acme, caller: input.caller ?? DEPLOYER, grant: input.grant ?? DEPLOY, job: { ...JOB, ...input.job } });

beforeAll(() => { api = serveManagementApi(); });
afterAll(() => {
  api.stop(true);
  for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
});
beforeEach(async () => {
  resetCloud();
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))}`;
  process.env["CONVEX_MANAGEMENT_API_URL"] = `http://127.0.0.1:${api.port}`;
  t = convexTest(schema, modules);
  acme = await connect("acme");
  other = await connect("other");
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

  test("with a grant on every server gets a key for one, never for the installing app's", async () => {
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

  test("outlives a disconnect, since every organization's connection seals the same one", async () => {
    await allow(other, "repository:r9", [{ ...DEPLOY, instance: "other" }]);
    expect(await run("connection:disconnect", { connection: acme, organization: "org-acme" })).toMatchObject({ status: "disconnected" });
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
  expect(await create("fresh")).toMatchObject({ status: "ready", resource: { id: "fresh", url: "https://fresh.convex.cloud" } });
});


test("Convex OAuth connects only with a team token for the existing recorded target and allocates nothing", async () => {
  const redirectUri = "https://jive-test.convex.site/connectors/oauth/callback";
  process.env.CONVEX_OAUTH_CLIENT_ID = "fixture-app";
  process.env.CONVEX_OAUTH_CLIENT_SECRET = "fixture-only";
  process.env.CONVEX_OAUTH_REDIRECT_URI = redirectUri;
  try {
    const connect = (serverUrl: string, redirect = redirectUri) => run("connection:connect", {
      requested: [...SERVER_RESOURCES], organization: "org-acme", reach: ["acme"], blob: JSON.stringify({
        code: "fixture-code", verifier: "v".repeat(43), redirectUri: redirect,
        serverName: "acme", serverUrl, ownProject: "jive-server",
      }),
    });
    expect(await connect("https://other.convex.cloud")).toMatchObject({ status: "refused" });
    expect(await connect("https://acme.convex.cloud", "https://foreign.example/connectors/oauth/callback")).toMatchObject({ status: "refused" });
    cloud.projectToken = true;
    expect(await connect("https://acme.convex.cloud")).toMatchObject({ status: "refused" });
    cloud.projectToken = false;
    expect(await connect("https://acme.convex.cloud")).toMatchObject({ status: "connected", connection: acme });
    expect(cloud.writes).toBe(0);
  } finally {
    for (const name of ENVIRONMENT.slice(2)) delete process.env[name];
  }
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
    request: { scopes: [], parameters: {} },
    warning: expect.stringContaining("Jive gets a token for the Convex team you choose"),
  });
});
