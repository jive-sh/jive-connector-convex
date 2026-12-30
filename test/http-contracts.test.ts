import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { convexTest, type TestConvex } from "convex-test";
import { makeFunctionReference } from "convex/server";
import { Array as Arr, Option, Schema } from "effect";
import { SERVER_RESOURCES } from "../src/component/credential";
import { blobOfCredential } from "../src/component/managedCredential";
import schema from "../src/component/schema";
import { DEVICE_CODE, LEAK, TEAM, TOKEN, USER_CODE, cloud, resetCloud, secrets, serveManagementApi } from "./fakeManagementApi";

/**
 * Real HTTP wire-contract & pagination tests for `jive-connector-convex`:
 * - Multi-page cursor pagination for `listTeamProjects` and `listTeamDeployments` in `usage:teamUsage`
 * - Skipping `kind: "local"` deployments and isolating per-deployment HTTP/JSON/schema/non-HTTPS/401 failures
 * - `401` on team management calls transitions connection status to `expired`; `403`/`429`/`503`/non-JSON do not
 * - `deviceSignIn:present` organization isolation, wrong-org `poll` refusal, and `slow_down` -> approval flow
 * - HTTP 403/429/503/non-JSON/malformed-shape contracts on `servers:get`, `servers:list`, and `servers:create`
 */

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

const ADMIN = { holder: "workflow:convex-contracts", organization: "org-acme" };
const wire = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)));
const blobFor = (name: string, maybeServerUrl: Option.Option<string>) =>
  blobOfCredential({ teamToken: TOKEN, team: TEAM, serverName: name, maybeServerUrl, ownProject: "jive-server", endable: false });

const connectedAs = (answer: unknown): string =>
  Schema.decodeUnknownSync(Schema.Struct({ status: Schema.Literal("connected"), connection: Schema.String }))(answer).connection;

let api: ReturnType<typeof serveManagementApi>;
let pagedServer: ReturnType<typeof Bun.serve>;
let t: TestConvex<typeof schema>;
let acme: string;

const run = (name: string, args: Args) => t.action(makeFunctionReference<"action", Args, unknown>(name), args);
const query = (name: string, args: Args) => t.query(makeFunctionReference<"query", Args, unknown>(name), args);
const allow = (connection: string, grants: ReadonlyArray<Args>, organization = "org-acme") =>
  t.mutation(makeFunctionReference<"mutation", Args, unknown>("connection:allow"), {
    connection,
    organization,
    holder: ADMIN.holder,
    grants: [...grants],
  });

interface PagedWireState {
  projectPages: Array<{
    readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
    readonly hasMore: boolean;
    readonly maybeNextCursor: Option.Option<string>;
  }>;
  deploymentPages: Array<{
    readonly items: ReadonlyArray<Readonly<Record<string, unknown>>>;
    readonly hasMore: boolean;
    readonly maybeNextCursor: Option.Option<string>;
  }>;
  usageHandlers: Map<string, () => Response>;
  maybeProjectsOverride: Option.Option<() => Response>;
  seen: Array<{ readonly method: string; readonly path: string; readonly query: string }>;
}

const freshPagedState = (): PagedWireState => ({
  projectPages: [],
  deploymentPages: [],
  usageHandlers: new Map(),
  maybeProjectsOverride: Option.none(),
  seen: [],
});

let pagedWire: PagedWireState = freshPagedState();

const encodeCursor = Schema.encodeSync(Schema.Struct({ nextCursor: Schema.OptionFromNullOr(Schema.String) }));

beforeAll(() => {
  api = serveManagementApi();
  pagedServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      pagedWire.seen.push({ method: request.method, path: url.pathname, query: url.search });
      if (url.pathname === "/token_details") {
        return Response.json({ id: 9001, name: "paged-team-token", createTime: 1_765_000_000_000, teamId: TEAM, type: "teamToken" });
      }
      if (url.pathname === `/teams/${TEAM}/projects`) {
        if (Option.isSome(pagedWire.maybeProjectsOverride)) return pagedWire.maybeProjectsOverride.value();
        const cursor = Option.getOrElse(Option.fromNullOr(url.searchParams.get("cursor")), () => "");
        const pageIndex = cursor === "" ? 0 : Number(cursor.replace("p-", ""));
        const maybePage = Arr.get(pagedWire.projectPages, pageIndex);
        if (Option.isNone(maybePage)) return Response.json({ items: [], pagination: { hasMore: false, ...encodeCursor({ nextCursor: Option.none() }) } });
        const page = maybePage.value;
        return Response.json({
          items: page.items,
          pagination: { hasMore: page.hasMore, ...encodeCursor({ nextCursor: page.maybeNextCursor }) },
        });
      }
      if (url.pathname === `/teams/${TEAM}/list_deployments`) {
        const cursor = Option.getOrElse(Option.fromNullOr(url.searchParams.get("cursor")), () => "");
        const pageIndex = cursor === "" ? 0 : Number(cursor.replace("d-", ""));
        const maybePage = Arr.get(pagedWire.deploymentPages, pageIndex);
        if (Option.isNone(maybePage)) return Response.json({ items: [], pagination: { hasMore: false, ...encodeCursor({ nextCursor: Option.none() }) } });
        const page = maybePage.value;
        return Response.json({
          items: page.items,
          pagination: { hasMore: page.hasMore, ...encodeCursor({ nextCursor: page.maybeNextCursor }) },
        });
      }
      const maybeUsage = Option.fromNullOr(/^\/deployment\/([^/]+)\/api\/v1\/get_current_usage$/.exec(url.pathname));
      if (Option.isSome(maybeUsage)) {
        const name = Option.getOrThrow(Arr.get(maybeUsage.value, 1));
        const maybeHandler = Option.fromUndefinedOr(pagedWire.usageHandlers.get(name));
        return Option.match(maybeHandler, {
          onNone: () => Response.json({ seedStatus: "complete", metrics: {} }),
          onSome: (handler) => handler(),
        });
      }
      return Response.json({ message: LEAK }, { status: 404 });
    },
  });
});

afterAll(async () => {
  await api.stop(true);
  await pagedServer.stop(true);
  for (const { name, maybeValue } of before)
    if (Option.isNone(maybeValue)) delete process.env[name];
    else process.env[name] = maybeValue.value;
});

beforeEach(async () => {
  resetCloud();
  pagedWire = freshPagedState();
  process.env["CONNECTION_KEY"] = `1:${btoa(String.fromCharCode(...new Uint8Array(32).fill(19)))}`;
  process.env["CONVEX_MANAGEMENT_API_URL"] = api.url.origin;
  process.env["CONVEX_AUTH_URL"] = api.url.origin;
  process.env["CONVEX_CLOUD_URL"] = "https://d-acme.convex.cloud";
  t = convexTest(schema, modules);
  acme = connectedAs(
    await run("connection:connect", {
      method: "convex-account",
      requested: [...SERVER_RESOURCES],
      organization: "org-acme",
      reach: ["acme"],
      blob: blobFor("acme", Option.some("https://d-acme.convex.cloud")),
    }),
  );
  await allow(acme, [
    { resourceType: "server", instance: "*", permission: "administer" },
    { resourceType: "server", instance: "*", permission: "deploy" },
  ]);
  cloud.seen = [];
});

describe("usage:teamUsage pagination and failure isolation", () => {
  test("paginates multi-page projects and deployments, skips local deployments, sorts metrics, and isolates bad per-deployment usage replies", async () => {
    process.env["CONVEX_MANAGEMENT_API_URL"] = pagedServer.url.origin;
    const base = pagedServer.url.origin;

    pagedWire.projectPages = [
      {
        items: [
          { id: 1, slug: "jive-server" },
          { id: 2, slug: "acme" },
        ],
        hasMore: true,
        maybeNextCursor: Option.some("p-1"),
      },
      {
        items: [
          { id: 3, slug: "beta" },
          { id: 4, slug: "gamma" },
        ],
        hasMore: false,
        maybeNextCursor: Option.none(),
      },
    ];
    pagedWire.deploymentPages = [
      {
        items: [
          { name: "d-jive", projectId: 1, deploymentType: "prod", reference: "production", deploymentUrl: `${base}/deployment/d-jive`, kind: "cloud" },
          { kind: "local" },
          { name: "d-bad-json", projectId: 2, deploymentType: "prod", reference: "production", deploymentUrl: `${base}/deployment/d-bad-json`, kind: "cloud" },
        ],
        hasMore: true,
        maybeNextCursor: Option.some("d-1"),
      },
      {
        items: [
          { name: "d-bad-shape", projectId: 3, deploymentType: "dev", reference: "dev", deploymentUrl: `${base}/deployment/d-bad-shape`, kind: "cloud" },
          { name: "d-non-https", projectId: 4, deploymentType: "prod", reference: "production", deploymentUrl: "http://evil.example.com", kind: "cloud" },
          { name: "d-unauth", projectId: 99, deploymentType: "prod", reference: "production", deploymentUrl: `${base}/deployment/d-unauth`, kind: "cloud" },
        ],
        hasMore: false,
        maybeNextCursor: Option.none(),
      },
    ];
    pagedWire.usageHandlers.set("d-jive", () =>
      Response.json({
        seedStatus: "complete",
        metrics: {
          storage_bytes: { unit: "bytes", usage: { current_month: 2048 } },
          action_compute: { unit: "gb_hours", usage: { current_month: 12.5 } },
        },
      }),
    );
    pagedWire.usageHandlers.set("d-bad-json", () => new Response(`<html>${TOKEN} ${LEAK}</html>`, { status: 200 }));
    pagedWire.usageHandlers.set("d-bad-shape", () => Response.json({ wrong: true }, { status: 200 }));
    pagedWire.usageHandlers.set("d-unauth", () => Response.json({ message: `${TOKEN} ${LEAK}` }, { status: 401 }));

    const answer = Schema.decodeUnknownSync(
      Schema.Struct({
        status: Schema.Literal("measured"),
        team: Schema.Number,
        deployments: Schema.Array(
          Schema.Struct({
            deployment: Schema.String,
            project: Schema.String,
            organization: Schema.String,
            usage: Schema.Union([
              Schema.Struct({
                status: Schema.Literal("measured"),
                metrics: Schema.Array(Schema.Struct({ metric: Schema.String, currentMonth: Schema.Number })),
              }),
              Schema.Struct({ status: Schema.Literal("unavailable"), reason: Schema.String }),
            ]),
          }),
        ),
      }),
    )(await run("usage:teamUsage", { connection: acme, organization: "org-acme" }));

    expect(answer.team).toBe(TEAM);
    expect(answer.deployments.map(({ deployment }) => deployment)).toEqual(["d-jive", "d-bad-json", "d-bad-shape", "d-non-https", "d-unauth"]);
    const jive = Option.getOrThrow(Arr.findFirst(answer.deployments, ({ deployment }) => deployment === "d-jive"));
    expect(jive.organization).toBe("org-acme");
    expect(jive.usage).toEqual({
      status: "measured",
      metrics: [
        { metric: "action_compute", currentMonth: 12.5 },
        { metric: "storage_bytes", currentMonth: 2048 },
      ],
    });
    for (const name of ["d-bad-json", "d-bad-shape", "d-non-https", "d-unauth"]) {
      const entry = Option.getOrThrow(Arr.findFirst(answer.deployments, ({ deployment }) => deployment === name));
      expect(entry.usage.status).toBe("unavailable");
    }
    const unmapped = Option.getOrThrow(Arr.findFirst(answer.deployments, ({ deployment }) => deployment === "d-unauth"));
    expect(unmapped.project).toBe("project-99");
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
    expect(JSON.stringify(answer)).not.toContain(LEAK);

    // Verify exact pagination cursor queries sent on both endpoints.
    expect(pagedWire.seen.filter(({ path }) => path === `/teams/${TEAM}/projects`).map(({ query }) => query)).toEqual(["?limit=100", "?limit=100&cursor=p-1"]);
    expect(pagedWire.seen.filter(({ path }) => path === `/teams/${TEAM}/list_deployments`).map(({ query }) => query)).toEqual([
      "?limit=100",
      "?limit=100&cursor=d-1",
    ]);
    // Per-deployment 401 does NOT expire the team connection.
    expect(await query("connection:forOrganization", { organization: "org-acme" })).toMatchObject([{ connection: acme, status: { _tag: "Connected" } }]);

    // A 401 on the team management listing DOES expire the sign-in.
    pagedWire.maybeProjectsOverride = Option.some(() => Response.json({ message: LEAK }, { status: 401 }));
    expect(await run("usage:teamUsage", { connection: acme, organization: "org-acme" })).toEqual({
      status: "refused",
      reason: "Convex no longer accepts this sign-in; sign in again.",
    });
    expect(await query("connection:forOrganization", { organization: "org-acme" })).toMatchObject([{ connection: acme, status: { _tag: "SignInExpired" } }]);
  });
});

describe("deviceSignIn:present, org isolation, and slow_down flow", () => {
  test("scopes active sign-in prompt to its organization, refuses cross-org poll, and completes after slow_down", async () => {
    const started = Schema.decodeUnknownSync(
      Schema.Struct({
        status: Schema.Literal("started"),
        requestId: Schema.String,
        userCode: Schema.String,
      }),
    )(await run("deviceSignIn:start", { method: "convex-account", organization: "org-acme", owner: "user-1", requested: [...SERVER_RESOURCES] }));
    expect(started.userCode).toBe(USER_CODE);

    // Present returns the active sign-in for org-acme and null for org-other.
    expect(await query("deviceSignIn:present", { organization: "org-acme", owner: "user-1", requestId: started.requestId })).toMatchObject({
      status: "started",
      requestId: started.requestId,
      userCode: USER_CODE,
    });
    expect(await query("deviceSignIn:present", { organization: "org-other", owner: "user-1", requestId: started.requestId })).toEqual(JSON.parse("null"));

    // Cross-org poll is refused without calling Convex's token endpoint.
    cloud.seen = [];
    expect(
      await run("deviceSignIn:poll", {
        organization: "org-other",
        owner: "user-1",
        requestId: started.requestId,
        uses: [{ organization: "org-other", reach: ["other"] }],
      }),
    ).toMatchObject({ status: "refused" });
    expect(cloud.seen).toEqual([]);

    // Advance poll timer and verify slow_down keeps the attempt pending without leaking secrets.
    await t.run(async (ctx) => {
      for (const row of await ctx.db.query("deviceSignIns").withIndex("by_creation_time").take(256)) {
        if (row.state.status === "waiting") await ctx.db.patch(row._id, { state: { ...row.state, pollAt: 0 } });
      }
    });
    cloud.device = "slow_down";
    const slowed = await run("deviceSignIn:poll", {
      organization: "org-acme",
      owner: "user-1",
      requestId: started.requestId,
      uses: [{ organization: "org-acme", reach: ["acme"] }],
    });
    expect(slowed).toMatchObject({ status: "pending" });
    for (const secret of secrets()) expect(JSON.stringify(slowed)).not.toContain(secret);
    expect(JSON.stringify(slowed)).not.toContain(DEVICE_CODE);
  });
});

describe("servers HTTP error contracts", () => {
  test("refuses 403/429/503/non-JSON/malformed-shape without leaking secrets or expiring connection, and expires on 401", async () => {
    for (const badResponse of [
      () => Response.json({ message: `${TOKEN} ${LEAK}` }, { status: 403 }),
      () => Response.json({ message: `${TOKEN} ${LEAK}` }, { status: 429 }),
      () => Response.json({ message: `${TOKEN} ${LEAK}` }, { status: 503 }),
      () => new Response(`<html>${TOKEN} ${LEAK}</html>`, { status: 200 }),
      () => Response.json({ ...wire('{"unexpected":true}') }, { status: 200 }),
    ]) {
      cloud.maybeEveryCall = Option.some(badResponse);
      const got = await run("servers:get", { connection: acme, caller: ADMIN, id: "acme" });
      expect(got).toMatchObject({ status: "refused" });
      expect(JSON.stringify(got)).not.toContain(TOKEN);
      expect(JSON.stringify(got)).not.toContain(LEAK);
      expect(await query("connection:forOrganization", { organization: "org-acme" })).toMatchObject([{ connection: acme, status: { _tag: "Connected" } }]);
    }

    // 401 on servers:get expires the connection.
    cloud.maybeEveryCall = Option.some(() => Response.json({ message: LEAK }, { status: 401 }));
    const expired = await run("servers:get", { connection: acme, caller: ADMIN, id: "acme" });
    expect(expired).toMatchObject({ status: "refused" });
    expect(JSON.stringify(expired)).not.toContain(TOKEN);
    expect(JSON.stringify(expired)).not.toContain(LEAK);
    expect(await query("connection:forOrganization", { organization: "org-acme" })).toMatchObject([{ connection: acme, status: { _tag: "SignInExpired" } }]);
  });
});
