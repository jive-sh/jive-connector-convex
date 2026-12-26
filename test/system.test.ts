import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Option, Result, pipe } from "effect";
import { SERVER_RESOURCES } from "../src/component/credential";
import { blobOfCredential, type ManagedCredential } from "../src/component/managedCredential";
import { DEPLOY_KEY_LIFETIME_MS } from "../src/component/managementApi/impl";
import { REFUSALS, blobOfDeviceSignIn, deploymentNameOf, type DeviceSignIn } from "../src/component/signIn";
import { convexSystem } from "../src/component/system";
import { DEVICE_CODE, LEAK, TEAM, TOKEN, cloud, liveTokens, resetCloud, serveManagementApi } from "./fakeManagementApi";

/** The connector's Convex code, against a fake Management API. The grant checks in front of it are the abstract's. */

let api: ReturnType<typeof serveManagementApi>;
beforeAll(() => { api = serveManagementApi(); });
afterAll(() => api.stop(true));
beforeEach(resetCloud);

const credential: ManagedCredential = {
  teamToken: TOKEN, team: TEAM, serverName: "acme", maybeServerUrl: Option.some("https://d-acme.convex.cloud"), ownProject: "jive-server", endable: false,
};
const call = (changes: Partial<ManagedCredential> = {}) => ({
  connection: "conn-1", token: { ...credential, ...changes }, ctx: {} as never, maybeImmutableIds: Option.none<ReadonlyArray<string>>(), caller: { holder: "repository:r1", organization: "org1" },
});
const system = () => convexSystem({ managementApiUrl: () => `http://127.0.0.1:${api.port}`, authUrl: () => `http://127.0.0.1:${api.port}` });
const run = async <A, E>(effect: Effect.Effect<A, E>): Promise<any> => {
  const result = await Effect.runPromise(pipe(effect, Effect.result));
  return Result.isFailure(result) ? { failed: result.failure } : result.success;
};

const deployGrant = { resourceType: "server", instance: "acme", permission: "deploy" };
const deployJob = { repository: { id: "r1", owner: "acme", name: "acme-organization" }, environment: "latest", step: "deploy" as const, idToken: null };
interface IssueInput {
  readonly grant?: Partial<typeof deployGrant>;
  readonly step?: "context" | "build" | "deploy";
  readonly credential?: Partial<ManagedCredential>;
  readonly pinned?: ReadonlyArray<string>;
}
const issue = (input: IssueInput = {}) =>
  run(system().issue({ ...call(input.credential), maybeImmutableIds: Option.fromUndefinedOr(input.pinned), grant: { ...deployGrant, ...input.grant }, job: { ...deployJob, ...(input.step === undefined ? {} : { step: input.step }) } }));

describe("a deploy job's key", () => {
  test("is for the organization's own production deployment, ends an hour later, and may only deploy and run internal functions", async () => {
    const before = Date.now();
    const answer = await issue();
    expect(answer).toEqual({ status: "issued", variables: { CONVEX_DEPLOY_KEY: "prod:d-acme|key-1" }, maybeExpiresAt: Option.some(expect.any(Number)) });
    expect(cloud.deployKeys).toHaveLength(1);
    const key = cloud.deployKeys[0]!;
    expect(key.deployment).toBe("d-acme");
    expect(answer.maybeExpiresAt).toEqual(Option.some(key.expiresAt));
    expect(key.expiresAt).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
    expect(key.expiresAt).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
    expect(DEPLOY_KEY_LIFETIME_MS).toBe(60 * 60 * 1000);
    expect(key.allowedActions).toEqual(["deployment:deploy", "deployment:functions:runInternalQueries", "deployment:functions:runInternalMutations", "deployment:functions:runInternalActions"]);
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
  });

  const refusals: ReadonlyArray<{ readonly name: string; readonly input: IssueInput; readonly reason: string }> = [
    { name: "a build job", input: { step: "build" }, reason: "only a deploy job gets a deploy key" },
    { name: "a context job", input: { step: "context" }, reason: "only a deploy job gets a deploy key" },
    { name: "another permission", input: { grant: { permission: "administer" } }, reason: "there is no credential for" },
    { name: "another resource type", input: { grant: { resourceType: "project" } }, reason: "there is no credential for" },
    { name: "another organization's server", input: { grant: { instance: "other" } }, reason: "the connection is for another server" },
    { name: "Jive's own server's project", input: { grant: { instance: "jive-server" } }, reason: "Jive's own server's project is no organization's" },
    { name: "a connection made for Jive's own server's project", input: { grant: { instance: "jive-server" }, credential: { serverName: "jive-server", maybeServerUrl: Option.some("https://d-jive-server.convex.cloud") } }, reason: "Jive's own server's project is no organization's" },
    { name: "a server recorded in another team", input: { credential: { team: TEAM + 1 } }, reason: "is not in the team the token is of" },
    { name: "a deployment that moved", input: { credential: { maybeServerUrl: Option.some("https://elsewhere.convex.cloud") } }, reason: "whose production deployment is the one recorded" },
    { name: "another deployment than the one the grant pins", input: { pinned: ["d-acme-before"] }, reason: "is not the one the grant names" },
    { name: "a server with no address recorded", input: { credential: { maybeServerUrl: Option.none() } }, reason: "whose production deployment is the one recorded" },
  ];
  for (const { name, input, reason } of refusals) {
    test(`is refused for ${name}, with nothing made`, async () => {
      expect(await issue(input)).toEqual({ status: "refused", reason: expect.stringContaining(reason) });
      expect(cloud.writes).toBe(0);
    });
  }

  test("is refused when the organization's project is gone, or has no cloud production deployment", async () => {
    const { projects, deployments } = cloud;
    cloud.projects = projects.filter(({ slug }) => slug !== "acme");
    expect(await issue()).toEqual({ status: "refused", reason: expect.stringContaining("has no project") });
    cloud.projects = projects;
    for (const changes of [{ deploymentType: "dev" }, { kind: "local" }]) {
      cloud.deployments = deployments.map((deployment) => deployment.name === "d-acme" ? { ...deployment, ...changes } : deployment);
      expect(await issue()).toEqual({ status: "refused", reason: expect.stringContaining("has no project") });
    }
    expect(cloud.writes).toBe(0);
  });

  test("is refused when the project's deployment is Jive's own server's", async () => {
    cloud.deployments = cloud.deployments.map((deployment) => deployment.name === "d-jive-server" ? { ...deployment, name: "d-acme" } : deployment);
    expect(await issue()).toEqual({ status: "refused", reason: "Jive's own server's deployment is no organization's" });
    expect(cloud.writes).toBe(0);
  });

  test("is refused when Jive's own server's project or deployment can't be found", async () => {
    const { projects, deployments } = cloud;
    cloud.projects = projects.filter(({ slug }) => slug !== "jive-server");
    expect(await issue()).toEqual({ status: "refused", reason: expect.stringContaining("own server's deployment could not be found") });
    cloud.projects = projects;
    cloud.deployments = deployments.filter(({ name }) => name !== "d-jive-server");
    expect(await issue()).toEqual({ status: "refused", reason: expect.stringContaining("own server's deployment could not be found") });
    expect(cloud.writes).toBe(0);
  });
});

describe("the recorded server among several deployments", () => {
  /** Another production deployment of a project, listed before or after the one already there. */
  const another = (projectId: number, name: string, place: "before" | "after") => {
    const added = { projectId, name, deploymentType: "prod", deploymentUrl: `https://${name}.convex.cloud`, kind: "cloud" };
    cloud.deployments = place === "before" ? [added, ...cloud.deployments] : [...cloud.deployments, added];
  };
  for (const place of ["before", "after"] as const) {
    test(`gets the key, never the other, when the other is listed ${place} it`, async () => {
      another(2, "acme-again", place);
      const deploymentNames = cloud.deployments.map(({ name }) => name);
      expect(await issue()).toMatchObject({ status: "issued" });
      expect(cloud.deployKeys.map(({ deployment }) => deployment)).toEqual(["d-acme"]);
      expect(await run(system().resources.server.get({ ...call(), id: "acme", parts: { name: "acme" } }))).toMatchObject({ status: "found", resource: { url: "https://d-acme.convex.cloud" } });
      expect(cloud.deployments.map(({ name }) => name)).toEqual(deploymentNames);
      expect(cloud.writes).toBe(1);
    });
  }
  test("is refused when none is the one recorded, or two claim its address", async () => {
    const { deployments } = cloud;
    cloud.deployments = deployments.map((deployment) => deployment.name === "d-acme" ? { ...deployment, deploymentUrl: "https://elsewhere.convex.cloud" } : deployment);
    another(2, "acme-again", "before");
    expect(await issue()).toMatchObject({ status: "refused" });
    cloud.deployments = [...deployments, { ...deployments.find(({ name }) => name === "d-acme")!, name: "d-acme-twin" }];
    expect(await issue()).toMatchObject({ status: "refused" });
    expect(cloud.writes).toBe(0);
  });
  test("with no address recorded is found only when it is the only one", async () => {
    const get = () => run(system().resources.server.get({ ...call({ maybeServerUrl: Option.none() }), id: "acme", parts: { name: "acme" } }));
    expect(await get()).toMatchObject({ status: "found" });
    another(2, "acme-again", "after");
    expect(await get()).toEqual({ status: "missing" });
  });
  for (const place of ["before", "after"] as const) {
    test(`is refused when it is any of Jive's own server's, the first or not (${place})`, async () => {
      another(1, "jive-server-again", place);
      cloud.deployments = cloud.deployments.map((deployment) => deployment.name === "d-jive-server" ? { ...deployment, name: "d-acme" } : deployment);
      expect(await issue()).toMatchObject({ status: "refused" });
      cloud.deployments = cloud.deployments.map((deployment) => deployment.name === "jive-server-again" ? { ...deployment, name: "d-acme" } : deployment.projectId === 1 ? { ...deployment, name: "d-jive-server" } : deployment);
      expect(await issue()).toMatchObject({ status: "refused" });
      expect(cloud.writes).toBe(0);
    });
  }
  test("is found beside a local deployment, which Convex lists with no address", async () => {
    cloud.deployments = [{ projectId: 2, name: "local-acme", deploymentType: "dev", kind: "local" } as never, ...cloud.deployments];
    expect(await issue()).toMatchObject({ status: "issued" });
  });
  test("that is created gets no second one: a project already there is refused, whatever it holds", async () => {
    cloud.deployments = cloud.deployments.filter(({ projectId }) => projectId !== 2);
    const create = () => run(system().resources.server.create({ ...call(), spec: { name: "acme", hosting: { kind: "managed", region: "aws-us-east-1" } } }));
    expect(await create()).toMatchObject({ status: "refused" });
    expect(cloud.writes).toBe(0);
  });
});

describe("a failure", () => {
  const failures = [
    { name: "that Convex reports", fail: () => { cloud.failing = "create_deploy_key"; }, changes: {}, failure: "SystemFailure" },
    { name: "to answer in JSON", fail: () => { cloud.notJson = true; }, changes: {}, failure: "SystemFailure" },
    { name: "of a token Convex refuses", fail: () => {}, changes: { teamToken: "stale-secret-token" }, failure: "SignInExpired" },
  ];
  for (const { name, fail, changes, failure } of failures) {
    test(`${name} never repeats Convex's reply or the token`, async () => {
      fail();
      const answer = JSON.stringify(await issue({ credential: changes }));
      expect(answer).toContain(failure);
      for (const secret of [LEAK, TOKEN, "stale-secret-token"]) expect(answer).not.toContain(secret);
    });
  }

  test("to read a credential this connector didn't store never repeats it", async () => {
    const blob = JSON.stringify({ teamToken: "leaked-blob-secret" });
    expect(() => system().tokenOf(blob)).toThrow(/^not a credential this connector stored$/);
    const answer = JSON.stringify(await run(system().exchange({ requested: SERVER_RESOURCES, blob })));
    expect(answer).toContain("SystemFailure");
    expect(answer).not.toContain("leaked-blob-secret");
  });

  test("is never an answer that holds the team token: the gate is told it is secret", () => {
    expect(system().secretsOf(system().tokenOf(blobOfCredential(credential)))).toContain(TOKEN);
  });
});

describe("connecting", () => {
  test("takes a token of the recorded team, and keeps the blob as given", async () => {
    const blob = blobOfCredential(credential);
    expect(await run(system().exchange({ requested: SERVER_RESOURCES, blob }))).toEqual({ credential: { blob, maybeExpiresAt: Option.none(), refreshable: false }, account: { id: "4242", name: "Convex team 4242" }, covers: SERVER_RESOURCES });
  });
  test("refuses a token of another team, and one Convex refuses", async () => {
    for (const changes of [{ team: TEAM + 1 }, { teamToken: "stale-secret-token" }]) {
      expect(await run(system().exchange({ requested: SERVER_RESOURCES, blob: blobOfCredential({ ...credential, ...changes }) }))).toEqual({ failed: { _tag: "SystemFailure", message: expect.any(String), maybeCode: Option.none() } });
    }
  });
});

describe("connecting by the Convex CLI's device sign-in", () => {
  const brought = (changes: Partial<DeviceSignIn> = {}) =>
    blobOfDeviceSignIn({ deviceCode: DEVICE_CODE, serverName: "acme", serverUrl: "https://d-acme.convex.cloud", ownProject: "jive-server", ...changes });
  const refusedFor = (code: keyof typeof REFUSALS) => ({ failed: { _tag: "SystemFailure", message: REFUSALS[code], maybeCode: Option.some(code) } });

  test("seals a team token of the server's team, ended with the connection, which covers the server", async () => {
    cloud.approvesEveryDeviceCode = true;
    const answer = await run(system().exchange({ requested: SERVER_RESOURCES, blob: brought() }));
    expect(answer).toMatchObject({ credential: { maybeExpiresAt: Option.none(), refreshable: false }, account: { id: "4242", name: "Convex team 4242" }, covers: SERVER_RESOURCES });
    const sealed = system().tokenOf(answer.credential.blob);
    expect({ ...sealed, maybeServerUrl: Option.getOrNull(sealed.maybeServerUrl) }).toEqual({
      teamToken: liveTokens("team").find(({ secret }) => secret !== TOKEN)!.secret, team: TEAM, serverName: "acme",
      maybeServerUrl: "https://d-acme.convex.cloud", ownProject: "jive-server", endable: true,
    });
    expect(liveTokens("personal")).toEqual([]);
  });

  test("refuses Jive's own server's project, and a server outside Convex's cloud, before Convex is asked anything", async () => {
    cloud.approvesEveryDeviceCode = true;
    expect(await run(system().exchange({ requested: SERVER_RESOURCES, blob: brought({ serverName: "jive-server", serverUrl: "https://d-jive-server.convex.cloud" }) }))).toEqual(refusedFor("ownProject"));
    expect(await run(system().exchange({ requested: SERVER_RESOURCES, blob: brought({ serverUrl: "https://convex.example.com" }) }))).toEqual(refusedFor("notACloudServer"));
    expect(cloud.seen).toEqual([]);
  });

  test("refuses a token Convex doesn't call a team token, and deletes it", async () => {
    cloud.approvesEveryDeviceCode = true;
    cloud.projectToken = true;
    expect(await run(system().exchange({ requested: SERVER_RESOURCES, blob: brought() }))).toEqual(refusedFor("convexUnusable"));
    expect(liveTokens("team").filter(({ secret }) => secret !== TOKEN)).toEqual([]);
    expect(liveTokens("personal")).toEqual([]);
  });
});

describe("ending a connection", () => {
  /** A team token as a device sign-in makes it, for this connection alone. */
  const minted = () => {
    const token = { secret: "convex-team-token-minted", kind: "team" as const, name: "jive-acme-minted", team: TEAM, expiresAt: null };
    cloud.live.set(token.secret, token);
    return { ...credential, teamToken: token.secret, endable: true };
  };

  test("deletes at Convex a team token the connection's own sign-in made", async () => {
    expect(await run(system().end({ token: minted() }))).toBeUndefined();
    expect(cloud.live.has("convex-team-token-minted")).toBe(false);
  });

  test("leaves a token an installing app wrote, which may serve its other connections", async () => {
    expect(await run(system().end({ token: credential }))).toBeUndefined();
    expect(cloud.live.has(TOKEN)).toBe(true);
    expect(cloud.seen).toEqual([]);
  });

  test("counts a token Convex no longer takes as ended", async () => {
    const token = minted();
    cloud.live.delete(token.teamToken);
    expect(await run(system().end({ token }))).toBeUndefined();
  });

  test("fails while Convex won't delete the token, so the connection is kept to be ended again", async () => {
    cloud.failing = "delete_access_token";
    expect(await run(system().end({ token: minted() }))).toEqual({ failed: { _tag: "SystemFailure", message: expect.any(String), maybeCode: Option.none() } });
    expect(cloud.live.has("convex-team-token-minted")).toBe(true);
  });
});

describe("a Convex cloud deployment's name", () => {
  test.each([
    { url: "https://d-acme.convex.cloud", name: "d-acme" },
    { url: "https://joyful-capybara-123.convex.cloud", name: "joyful-capybara-123" },
    { url: "https://calm-cow-456.eu-west-1.convex.cloud", name: "calm-cow-456" },
  ])("is read off $url", ({ url, name }) => {
    expect(deploymentNameOf(url)).toEqual(Option.some(name));
  });

  test.each([
    { url: "https://d-acme.convex.cloud/" },
    { url: "https://d-acme.convex.cloud/api" },
    { url: "https://d-acme.convex.cloud:443" },
    { url: "https://user@d-acme.convex.cloud" },
    { url: "http://d-acme.convex.cloud" },
    { url: "https://d-acme.convex.site" },
    { url: "https://convex.cloud" },
    { url: "https://a.b.c.convex.cloud" },
    { url: "https://Upper.convex.cloud" },
    { url: "https://convex.example.com" },
    { url: "http://127.0.0.1:3210" },
    { url: "not an address" },
  ])("is none for $url", ({ url }) => {
    expect(deploymentNameOf(url)).toEqual(Option.none());
  });
});

describe("a server", () => {
  const managed = { kind: "managed" as const, region: "aws-us-east-1" };
  const create = (input: { readonly name?: string; readonly hosting?: typeof managed | { readonly kind: "selfHosted"; readonly url: string }; readonly credential?: Partial<ManagedCredential> } = {}) =>
    run(system().resources.server.create({ ...call({ serverName: "fresh", maybeServerUrl: Option.none(), ...input.credential }), spec: { name: input.name ?? "fresh", hosting: input.hosting ?? managed } }));

  test("is created as a project and production deployment in the team", async () => {
    expect(await create()).toEqual({ status: "ready", resource: { id: "fresh", name: "fresh", url: "https://d-fresh.convex.cloud", hosting: "managed" } });
    expect(cloud.projects.at(-1)).toMatchObject({ slug: "fresh", team: TEAM });
  });
  test("is never adopted from a project already there, Jive's own server's included", async () => {
    expect(await create({ name: "other", credential: { serverName: "other" } })).toEqual({ status: "refused", reason: expect.stringContaining("already has a project") });
    expect(await create({ name: "jive-server", credential: { serverName: "jive-server" } })).toEqual({ status: "refused", reason: expect.stringContaining("own server's project") });
    expect(cloud.writes).toBe(0);
  });
  test("is not created in place of one a grant pins", async () => {
    expect(await run(system().resources.server.create({ ...call({ serverName: "fresh" }), maybeImmutableIds: Option.some(["d-fresh"]), spec: { name: "fresh", hosting: managed } }))).toMatchObject({ status: "refused" });
    expect(cloud.writes).toBe(0);
  });
  test("is not created under another name than the connection's, in another region, for another team or self-hosted", async () => {
    expect(await create({ name: "elsewhere" })).toMatchObject({ status: "refused" });
    expect(await create({ hosting: { ...managed, region: "eu-west-1" } })).toMatchObject({ status: "refused" });
    expect(await create({ hosting: { kind: "selfHosted", url: "https://own.example" } })).toMatchObject({ status: "refused" });
    expect(await create({ credential: { team: TEAM + 1 } })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toBe(0);
  });
  test("whose deployment could not be made says a person must remove the project, and is refused from then on", async () => {
    cloud.failing = "create_deployment";
    const answer = await create();
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining("A person must remove the project") });
    expect(JSON.stringify(answer)).not.toContain(LEAK);
    cloud.failing = undefined;
    expect(await create()).toEqual({ status: "refused", reason: expect.stringContaining("already has a project") });
  });
  test("is read and listed only when it is the connection's", async () => {
    const get = (id: string, maybeImmutableIds: Option.Option<ReadonlyArray<string>> = Option.none()) => run(system().resources.server.get({ ...call(), id, parts: { name: id }, maybeImmutableIds }));
    expect(await get("acme")).toEqual({ status: "found", resource: { id: "acme", name: "acme", url: "https://d-acme.convex.cloud", hosting: "managed" } });
    expect(await get("acme", Option.some(["d-acme-before", "d-acme"]))).toMatchObject({ status: "found" });
    expect(await get("acme", Option.some(["d-acme-before"]))).toEqual({ status: "missing" });
    for (const id of ["other", "jive-server", "nothing"]) expect(await get(id)).toEqual({ status: "missing" });
    expect(await run(system().resources.server.list({ ...call(), parent: {} }))).toMatchObject([{ id: "acme" }]);
    expect(await run(system().resources.server.list({ ...call({ serverName: "jive-server" }), parent: {} }))).toEqual([]);
  });
  test("is neither changed nor deleted by the connector", async () => {
    expect(await run(system().resources.server.update({ ...call(), id: "acme", parts: { name: "acme" }, changes: {} }))).toMatchObject({ status: "refused" });
    expect(await run(system().resources.server.remove({ ...call(), id: "acme", parts: { name: "acme" } }))).toMatchObject({ status: "personNeeded" });
    expect(cloud.writes).toBe(0);
  });
});
