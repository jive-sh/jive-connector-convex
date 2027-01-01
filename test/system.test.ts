import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Array as Arr, Effect, Option, Result, Schema, pipe } from "effect";
import type { SystemCtx } from "jive-abstract-connector";
import { SERVER_RESOURCES } from "../src/component/credential";
import { blobOfCredential, type ConvexCredential, type DeploymentKeyCredential, type ManagedCredential } from "../src/component/managedCredential";
import { DEPLOY_KEY_LIFETIME_MS } from "../src/component/managementApi/impl";
import { REFUSALS, blobOfDeviceSignIn, deploymentNameOf, type DeviceSignIn } from "../src/component/signIn";
import { convexSystem } from "../src/component/system";
import { DEVICE_CODE, LEAK, TEAM, TOKEN, cloud, liveTokens, resetCloud, serveManagementApi, type Deployment, type IssuedToken } from "./fakeManagementApi";

/** The connector's Convex code, against a fake Management API. The reach and ownership checks in front of it are the abstract's. */

let api: ReturnType<typeof serveManagementApi>;
beforeAll(() => {
  api = serveManagementApi();
});
afterAll(() => api.stop(true));
beforeEach(resetCloud);

const credential: ManagedCredential = {
  teamToken: TOKEN,
  team: TEAM,
  serverName: "acme",
  maybeServerUrl: Option.some("https://d-acme.convex.cloud"),
  ownProject: "jive-server",
  endable: false,
};
const notCalled = async () => {
  throw new Error("this connector's code calls no function of its component");
};
const ctx: SystemCtx = { runQuery: notCalled, runMutation: notCalled, runAction: notCalled };
const call = (token: ConvexCredential = credential, reach: ReadonlyArray<string> = [token.serverName]) => ({
  connection: "conn-1",
  organization: "org1",
  reach,
  token,
  ctx,
});
const system = () => convexSystem({ managementApiUrl: () => api.url.origin, authUrl: () => api.url.origin });
const run = async <A, E>(effect: Effect.Effect<A, E>): Promise<unknown> => {
  const result = await Effect.runPromise(pipe(effect, Effect.result));
  return Result.isFailure(result) ? { failed: result.failure } : result.success;
};
const first = <A>(list: ReadonlyArray<A>): A => Option.getOrThrow(Arr.head(list));
/** The deployments with `change` made to the one of that name. */
const changed = (name: string, change: (deployment: Deployment) => Deployment) =>
  cloud.deployments.map((deployment) => (deployment.name === name ? change(deployment) : deployment));

const deployGrant = { resourceType: "server", instance: "acme", permission: "deploy" };
const NO_ID_TOKEN = Schema.encodeSync(Schema.Struct({ idToken: Schema.OptionFromNullOr(Schema.String) }))({ idToken: Option.none() });
interface IssueInput {
  readonly grant: typeof deployGrant;
  readonly step: "context" | "build" | "deploy";
  readonly credential: ConvexCredential;
  readonly reach: ReadonlyArray<string>;
}
const DEPLOY: IssueInput = { grant: deployGrant, step: "deploy", credential, reach: [credential.serverName] };
const issue = ({ grant, step, credential: token, reach } = DEPLOY) =>
  run(
    system().issue({
      ...call(token, reach),
      grant,
      job: { repository: { id: "r1", owner: "acme", name: "acme-organization" }, environment: "latest", step, ...NO_ID_TOKEN },
    }),
  );

describe("deployment-key credentials", () => {
  const deployKey = "d-acme|test-admin-key";
  const deployment = (): DeploymentKeyCredential => ({
    kind: "deployment-key",
    deployKey,
    serverName: "acme",
    deploymentName: "d-acme",
    serverUrl: api.url.origin,
    hosting: "selfHosted",
  });
  const exchange = (blob: string) =>
    run(
      system().exchange({
        requested: SERVER_RESOURCES,
        organization: "acme",
        maybeMethod: Option.some("deployment-key"),
        blob,
      }),
    );
  const answerWith = (answer: () => Response) => {
    cloud.maybeOverride = Option.some({ path: "/api/v1/list_environment_variables", answer });
  };

  test("checks the handed-off key at the deployment and seals only the credential", async () => {
    answerWith(() => Response.json({ environmentVariables: { DATA: LEAK } }));
    const token = deployment();
    const blob = JSON.stringify(token);
    const answer = await exchange(blob);
    expect(answer).toEqual({
      credential: { blob, maybeExpiresAt: Option.none(), refreshable: false },
      account: { id: "d-acme", name: "acme" },
      covers: SERVER_RESOURCES,
    });
    expect(JSON.stringify(answer)).not.toContain(LEAK);
    expect(cloud.seen).toEqual([
      { method: "GET", path: "/api/v1/list_environment_variables", body: "", maybeAuthorization: Option.some(`Convex ${deployKey}`) },
    ]);
    expect(system().tokenOf(blob)).toEqual(token);
    expect(system().secretsOf(token)).toEqual([deployKey]);
    expect(await run(system().refresh({ blob }))).toMatchObject({
      failed: { message: "a Convex deployment key doesn't expire, so there is nothing to refresh" },
    });
    await Effect.runPromise(system().end({ token }));
    expect(cloud.seen).toHaveLength(1);
  });

  test.each([401, 403, 500, 302, 200])("refuses an invalid HTTP %i response without disclosing secrets or following redirects", async (status) => {
    answerWith(() => Response.json({ error: deployKey }, { status, headers: { location: api.url.origin + "/redirected" } }));
    const answer = await exchange(JSON.stringify(deployment()));
    expect(answer).toMatchObject({
      failed: { _tag: "SystemFailure", maybeCode: Option.some(status === 401 || status === 403 ? "deploymentKeyRefused" : "deploymentUnavailable") },
    });
    expect(JSON.stringify(answer)).not.toContain(deployKey);
    expect(cloud.seen).toHaveLength(1);
  });

  test.each([
    "http://example.org",
    "http://localhost:3000",
    "http://127.0.0.1",
    "http://127.0.0.1:3000@evil.example",
    "http://127.1:3000",
    "https://user@example.org",
    "https://example.org/path",
    "https://example.org?query",
    "invalid",
  ])("rejects %s before making a request", async (serverUrl) => {
    for (const input of [
      { ...deployment(), serverUrl },
      { "server-url": serverUrl, "deploy-key": deployKey },
    ]) {
      const blob = JSON.stringify(input);
      const answer = await exchange(blob);
      expect(answer).toMatchObject({ failed: { maybeCode: Option.some("invalidDeployment") } });
      expect(JSON.stringify(answer)).not.toContain(deployKey);
      expect(() => system().tokenOf(blob)).toThrow("not a credential this connector stored");
    }
    expect(cloud.seen).toEqual([]);
  });

  test.each(["http://127.0.0.1:80", "https://server.example.org:443/"])("accepts an explicit default port on %s", (serverUrl) => {
    const credential = { ...deployment(), serverUrl };
    expect(system().tokenOf(JSON.stringify(credential))).toEqual(credential);
  });

  test("an unreachable deployment fails without disclosing the key", async () => {
    const answer = await exchange(JSON.stringify({ ...deployment(), serverUrl: "http://127.0.0.1:1" }));
    expect(answer).toMatchObject({ failed: { maybeCode: Option.some("deploymentUnavailable") } });
    expect(JSON.stringify(answer)).not.toContain(deployKey);
  });

  test("refuses team credentials under the deployment-key method, including a team token entered as an admin key", async () => {
    for (const blob of [blobOfCredential(credential), JSON.stringify({ "server-url": api.url.origin, "deploy-key": TOKEN })]) {
      expect(await exchange(blob)).toMatchObject({ failed: { maybeCode: Option.some("invalidDeployment") } });
    }
    expect(
      await run(
        system().exchange({
          organization: "acme",
          maybeMethod: Option.some("convex-account"),
          requested: SERVER_RESOURCES,
          blob: JSON.stringify(deployment()),
        }),
      ),
    ).toMatchObject({ failed: { maybeCode: Option.some("wrongMethod") } });
    expect(cloud.seen).toEqual([]);
  });

  test("binds a managed handoff to the same cloud deployment in the key and URL", () => {
    const managed: DeploymentKeyCredential = {
      ...deployment(),
      hosting: "managed",
      serverUrl: "https://d-acme.eu-west-1.convex.cloud",
      deployKey: "prod:d-acme|example",
    };
    expect(system().tokenOf(JSON.stringify(managed))).toEqual(managed);
    for (const change of [
      { deploymentName: "another" },
      { deployKey: "prod:another|example" },
      { deployKey: "project:team:project|example" },
      { deployKey: TOKEN },
    ]) {
      expect(() => system().tokenOf(JSON.stringify({ ...managed, ...change }))).toThrow("not a credential this connector stored");
    }
  });

  test("issues only the scoped key to a matching deploy step, grant, and reach", async () => {
    const scoped = { ...DEPLOY, credential: deployment() };
    const expected = {
      status: "issued",
      variables: { CONVEX_DEPLOY_KEY: deployKey },
      allowScopedSecrets: ["CONVEX_DEPLOY_KEY"],
      maybeExpiresAt: Option.none(),
    };
    expect(await issue(scoped)).toEqual(expected);
    for (const change of [{ resourceType: "project" }, { instance: "other" }, { permission: "administer" }]) {
      expect(await issue({ ...scoped, grant: { ...deployGrant, ...change } })).toMatchObject({ status: "refused" });
    }
    expect(await issue({ ...scoped, step: "build" })).toMatchObject({ status: "refused" });
    expect(await issue({ ...scoped, reach: ["other"] })).toEqual({ status: "refused", reason: 'the connection doesn\'t reach "acme"' });
    expect(cloud.seen).toEqual([]);
  });

  test("resolves its server to deploymentName and accepts deploymentName on get, update and remove while enforcing reach", async () => {
    const token = deployment();
    const expectedResource = { id: "acme", name: "acme", url: api.url.origin, hosting: "selfHosted" };
    expect(await run(system().resources.server.resolve({ ...call(token), name: "acme", parts: { name: "acme" } }))).toEqual({
      status: "resolved",
      immutableId: "d-acme",
    });
    expect(await run(system().resources.server.resolve({ ...call(token, ["*"]), name: "other", parts: { name: "other" } }))).toEqual({ status: "not_found" });
    expect(await run(system().resources.server.resolve({ ...call(token, ["other"]), name: "acme", parts: { name: "acme" } }))).toEqual({
      failed: { _tag: "SystemFailure", message: 'the connection doesn\'t reach "acme"', maybeCode: Option.none() },
    });
    expect(await run(system().resources.server.get({ ...call(token), id: "d-acme", parts: {} }))).toEqual({ status: "found", resource: expectedResource });
    expect(await run(system().resources.server.update({ ...call(token), id: "d-acme", parts: {}, changes: {} }))).toEqual({
      status: "refused",
      reason: "a server has nothing to change",
    });
    expect(await run(system().resources.server.remove({ ...call(token), id: "d-acme", parts: {} }))).toEqual({
      status: "personNeeded",
      reason: 'deleting the server "acme" deletes everything it holds, so a person does it',
      url: "https://dashboard.convex.dev",
    });
    expect(await run(system().resources.server.get({ ...call(token), id: "d-other", parts: {} }))).toEqual({ status: "missing" });
    expect(await run(system().resources.server.update({ ...call(token), id: "d-other", parts: {}, changes: {} }))).toEqual({ status: "missing" });
    expect(await run(system().resources.server.remove({ ...call(token), id: "d-other", parts: {} }))).toEqual({ status: "missing" });
    expect(await run(system().resources.server.get({ ...call(token, ["other"]), id: "d-acme", parts: {} }))).toEqual({
      failed: { _tag: "SystemFailure", message: 'the connection doesn\'t reach "acme"', maybeCode: Option.none() },
    });
    expect(await run(system().resources.server.update({ ...call(token, ["other"]), id: "d-acme", parts: {}, changes: {} }))).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(await run(system().resources.server.remove({ ...call(token, ["other"]), id: "d-acme", parts: {} }))).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(cloud.seen).toEqual([]);
  });
});

describe("a deploy job's key", () => {
  test("is for the organization's own production deployment, ends an hour later, and may only deploy and run internal functions", async () => {
    const before = Date.now();
    const answer = await issue();
    expect(answer).toEqual({ status: "issued", variables: { CONVEX_DEPLOY_KEY: "prod:d-acme|key-1" }, maybeExpiresAt: Option.some(expect.any(Number)) });
    expect(cloud.deployKeys).toHaveLength(1);
    const key = first(cloud.deployKeys);
    expect(key.deployment).toBe("d-acme");
    expect(answer).toMatchObject({ maybeExpiresAt: Option.some(key.expiresAt) });
    expect(key.expiresAt).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
    expect(key.expiresAt).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
    expect(DEPLOY_KEY_LIFETIME_MS).toBe(60 * 60 * 1000);
    expect(key.allowedActions).toEqual([
      "deployment:deploy",
      "deployment:functions:runInternalQueries",
      "deployment:functions:runInternalMutations",
      "deployment:functions:runInternalActions",
    ]);
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
  });

  const refusals: ReadonlyArray<{ readonly name: string; readonly input: IssueInput; readonly reason: string }> = [
    { name: "a build job", input: { ...DEPLOY, step: "build" }, reason: "only a deploy job gets a deploy key" },
    { name: "a context job", input: { ...DEPLOY, step: "context" }, reason: "only a deploy job gets a deploy key" },
    { name: "another permission", input: { ...DEPLOY, grant: { ...deployGrant, permission: "administer" } }, reason: "there is no credential for" },
    { name: "another resource type", input: { ...DEPLOY, grant: { ...deployGrant, resourceType: "project" } }, reason: "there is no credential for" },
    {
      name: "another organization's server",
      input: { ...DEPLOY, grant: { ...deployGrant, instance: "other" } },
      reason: "the connection is for another server",
    },
    {
      name: "Jive's own server's project",
      input: { ...DEPLOY, grant: { ...deployGrant, instance: "jive-server" } },
      reason: "Jive's own server's project is no organization's",
    },
    {
      name: "a connection made for Jive's own server's project",
      input: {
        ...DEPLOY,
        grant: { ...deployGrant, instance: "jive-server" },
        credential: { ...credential, serverName: "jive-server", maybeServerUrl: Option.some("https://d-jive-server.convex.cloud") },
      },
      reason: "Jive's own server's project is no organization's",
    },
    {
      name: "a server recorded in another team",
      input: { ...DEPLOY, credential: { ...credential, team: TEAM + 1 } },
      reason: "is not in the team the token is of",
    },
    {
      name: "a deployment that moved",
      input: { ...DEPLOY, credential: { ...credential, maybeServerUrl: Option.some("https://elsewhere.convex.cloud") } },
      reason: "whose production deployment is the one recorded",
    },
    {
      name: "a server outside the connection's reach",
      input: { ...DEPLOY, reach: ["other"] },
      reason: 'the connection doesn\'t reach "acme"',
    },
    {
      name: "a server with no address recorded",
      input: { ...DEPLOY, credential: { ...credential, maybeServerUrl: Option.none() } },
      reason: "whose production deployment is the one recorded",
    },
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
      cloud.deployments = deployments;
      cloud.deployments = changed("d-acme", (deployment) => ({ ...deployment, ...changes }));
      expect(await issue()).toEqual({ status: "refused", reason: expect.stringContaining("has no project") });
    }
    expect(cloud.writes).toBe(0);
  });

  test("is refused when the project's deployment is Jive's own server's", async () => {
    cloud.deployments = changed("d-jive-server", (deployment) => ({ ...deployment, name: "d-acme" }));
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
    const added = { projectId, name, deploymentType: "prod", maybeDeploymentUrl: Option.some(`https://${name}.convex.cloud`), kind: "cloud" };
    cloud.deployments = place === "before" ? [added, ...cloud.deployments] : [...cloud.deployments, added];
  };
  for (const place of ["before", "after"] as const) {
    test(`gets the key, never the other, when the other is listed ${place} it`, async () => {
      another(2, "acme-again", place);
      const deploymentNames = cloud.deployments.map(({ name }) => name);
      expect(await issue()).toMatchObject({ status: "issued" });
      expect(cloud.deployKeys.map(({ deployment }) => deployment)).toEqual(["d-acme"]);
      expect(await run(system().resources.server.get({ ...call(), id: "acme", parts: { name: "acme" } }))).toMatchObject({
        status: "found",
        resource: { url: "https://d-acme.convex.cloud" },
      });
      expect(cloud.deployments.map(({ name }) => name)).toEqual(deploymentNames);
      expect(cloud.writes).toBe(1);
    });
  }
  test("is refused when none is the one recorded, or two claim its address", async () => {
    const { deployments } = cloud;
    cloud.deployments = changed("d-acme", (deployment) => ({ ...deployment, maybeDeploymentUrl: Option.some("https://elsewhere.convex.cloud") }));
    another(2, "acme-again", "before");
    expect(await issue()).toMatchObject({ status: "refused" });
    cloud.deployments = [...deployments, { ...first(deployments.filter(({ name }) => name === "d-acme")), name: "d-acme-twin" }];
    expect(await issue()).toMatchObject({ status: "refused" });
    expect(cloud.writes).toBe(0);
  });
  test("with no address recorded is found only when it is the only one", async () => {
    const get = () => run(system().resources.server.get({ ...call({ ...credential, maybeServerUrl: Option.none() }), id: "acme", parts: { name: "acme" } }));
    expect(await get()).toMatchObject({ status: "found" });
    another(2, "acme-again", "after");
    expect(await get()).toEqual({ status: "missing" });
  });
  for (const place of ["before", "after"] as const) {
    test(`is refused when it is any of Jive's own server's, the first or not (${place})`, async () => {
      another(1, "jive-server-again", place);
      cloud.deployments = changed("d-jive-server", (deployment) => ({ ...deployment, name: "d-acme" }));
      expect(await issue()).toMatchObject({ status: "refused" });
      cloud.deployments = cloud.deployments.map((deployment) =>
        deployment.name === "jive-server-again"
          ? { ...deployment, name: "d-acme" }
          : deployment.projectId === 1
            ? { ...deployment, name: "d-jive-server" }
            : deployment,
      );
      expect(await issue()).toMatchObject({ status: "refused" });
      expect(cloud.writes).toBe(0);
    });
  }
  test("is found beside a local deployment, which Convex lists with no address", async () => {
    cloud.deployments = [{ projectId: 2, name: "local-acme", deploymentType: "dev", kind: "local", maybeDeploymentUrl: Option.none() }, ...cloud.deployments];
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
    {
      name: "that Convex reports",
      fail: () => {
        cloud.maybeFailing = Option.some("create_deploy_key");
      },
      teamToken: TOKEN,
      failure: "SystemFailure",
    },
    {
      name: "to answer in JSON",
      fail: () => {
        cloud.notJson = true;
      },
      teamToken: TOKEN,
      failure: "SystemFailure",
    },
    { name: "of a token Convex refuses", fail: () => {}, teamToken: "stale-secret-token", failure: "SignInExpired" },
  ];
  for (const { name, fail, teamToken, failure } of failures) {
    test(`${name} never repeats Convex's reply or the token`, async () => {
      fail();
      const answer = JSON.stringify(await issue({ ...DEPLOY, credential: { ...credential, teamToken } }));
      expect(answer).toContain(failure);
      for (const secret of [LEAK, TOKEN, "stale-secret-token"]) expect(answer).not.toContain(secret);
    });
  }

  test("to read a credential this connector didn't store never repeats it", async () => {
    const blob = JSON.stringify({ teamToken: "leaked-blob-secret" });
    expect(() => system().tokenOf(blob)).toThrow(/^not a credential this connector stored$/);
    const answer = JSON.stringify(
      await run(system().exchange({ organization: "acme", maybeMethod: Option.some("convex-account"), requested: SERVER_RESOURCES, blob })),
    );
    expect(answer).toContain("SystemFailure");
    expect(answer).not.toContain("leaked-blob-secret");
  });

  test("is never an answer that holds the team token: the gate is told it is secret", () => {
    expect(system().secretsOf(system().tokenOf(blobOfCredential(credential)))).toContain(TOKEN);
  });
});

describe("the text a connection seals", () => {
  const { teamToken, team, serverName, ownProject } = credential;
  const kept = { teamToken, team, serverName, ownProject };

  test("is read back as it was, with or without an address", () => {
    const text = '{"teamToken":"convex-team-test-token","team":4242,"serverName":"acme","ownProject":"jive-server","endable":true,"serverUrl":';
    expect(blobOfCredential({ ...kept, maybeServerUrl: Option.some("https://d-acme.convex.cloud"), endable: true })).toBe(
      `${text}"https://d-acme.convex.cloud"}`,
    );
    expect(blobOfCredential({ ...kept, maybeServerUrl: Option.none(), endable: true })).toBe(`${text}null}`);
    for (const maybeServerUrl of [Option.none(), Option.some("https://d-acme.convex.cloud")]) {
      const whole = { ...kept, maybeServerUrl, endable: true };
      expect(system().tokenOf(blobOfCredential(whole))).toEqual(whole);
    }
  });

  test("from before 0.2.0, which doesn't say whose token it holds, ends none", () => {
    expect(system().tokenOf(JSON.stringify({ ...kept, serverUrl: "https://d-acme.convex.cloud" }))).toEqual(credential);
  });

  test.each([
    { name: "no team token", blob: { ...kept, teamToken: "", serverUrl: "https://d-acme.convex.cloud" } },
    { name: "no word on the address", blob: kept },
    { name: "an address that is no text", blob: { ...kept, serverUrl: 7 } },
  ])("is no credential with $name", ({ blob }) => {
    expect(() => system().tokenOf(JSON.stringify(blob))).toThrow("not a credential this connector stored");
  });
});

describe("connecting", () => {
  test("takes a token of the recorded team, and keeps the blob as given", async () => {
    const blob = blobOfCredential(credential);
    expect(await run(system().exchange({ organization: "acme", maybeMethod: Option.some("convex-account"), requested: SERVER_RESOURCES, blob }))).toEqual({
      credential: { blob, maybeExpiresAt: Option.none(), refreshable: false },
      account: { id: "4242", name: "Convex team 4242" },
      covers: SERVER_RESOURCES,
    });
  });
  test("refuses a token of another team, and one Convex refuses", async () => {
    for (const changes of [{ team: TEAM + 1 }, { teamToken: "stale-secret-token" }]) {
      expect(
        await run(
          system().exchange({
            organization: "acme",
            maybeMethod: Option.some("convex-account"),
            requested: SERVER_RESOURCES,
            blob: blobOfCredential({ ...credential, ...changes }),
          }),
        ),
      ).toEqual({
        failed: { _tag: "SystemFailure", message: expect.any(String), maybeCode: Option.none() },
      });
    }
  });
});

describe("connecting by the Convex CLI's device sign-in", () => {
  const APPROVED: DeviceSignIn = { deviceCode: DEVICE_CODE, serverName: "acme", serverUrl: "https://d-acme.convex.cloud", ownProject: "jive-server" };
  const exchange = (brought = APPROVED) =>
    run(
      system().exchange({ organization: "acme", maybeMethod: Option.some("convex-account"), requested: SERVER_RESOURCES, blob: blobOfDeviceSignIn(brought) }),
    );
  const Exchanged = Schema.Struct({ credential: Schema.Struct({ blob: Schema.String }) });
  const refusedFor = (code: keyof typeof REFUSALS) => ({ failed: { _tag: "SystemFailure", message: REFUSALS[code], maybeCode: Option.some(code) } });

  test("seals a team token of the server's team, ended with the connection, which covers the server", async () => {
    cloud.approvesEveryDeviceCode = true;
    const answer = await exchange();
    expect(answer).toMatchObject({
      credential: { maybeExpiresAt: Option.none(), refreshable: false },
      account: { id: "4242", name: "Convex team 4242" },
      covers: SERVER_RESOURCES,
    });
    const { blob } = Schema.decodeUnknownSync(Exchanged)(answer).credential;
    const teamToken = first(liveTokens("team").filter(({ secret }) => secret !== TOKEN)).secret;
    expect(system().tokenOf(blob)).toEqual({
      teamToken,
      team: TEAM,
      serverName: "acme",
      maybeServerUrl: Option.some("https://d-acme.convex.cloud"),
      ownProject: "jive-server",
      endable: true,
    });
    expect(blob).toBe(
      `{"teamToken":"${teamToken}","team":4242,"serverName":"acme","ownProject":"jive-server","endable":true,"serverUrl":"https://d-acme.convex.cloud"}`,
    );
    expect(liveTokens("personal")).toEqual([]);
  });

  test("refuses Jive's own server's project, and a server outside Convex's cloud, before Convex is asked anything", async () => {
    cloud.approvesEveryDeviceCode = true;
    expect(await exchange({ ...APPROVED, serverName: "jive-server", serverUrl: "https://d-jive-server.convex.cloud" })).toEqual(refusedFor("ownProject"));
    expect(await exchange({ ...APPROVED, serverUrl: "https://convex.example.com" })).toEqual(refusedFor("notACloudServer"));
    expect(cloud.seen).toEqual([]);
  });

  test("refuses a token Convex doesn't call a team token, and deletes it", async () => {
    cloud.approvesEveryDeviceCode = true;
    cloud.projectToken = true;
    expect(await exchange()).toEqual(refusedFor("convexUnusable"));
    expect(liveTokens("team").filter(({ secret }) => secret !== TOKEN)).toEqual([]);
    expect(liveTokens("personal")).toEqual([]);
  });
});

describe("ending a connection", () => {
  /** A team token as a device sign-in makes it, for this connection alone. */
  const minted = () => {
    const token: IssuedToken = {
      secret: "convex-team-token-minted",
      kind: "team",
      name: "jive-acme-minted",
      maybeTeam: Option.some(TEAM),
      maybeExpiresAt: Option.none(),
    };
    cloud.live.set(token.secret, token);
    return { ...credential, teamToken: token.secret, endable: true };
  };

  const end = async (token: ManagedCredential) => Result.isSuccess(await Effect.runPromise(Effect.result(system().end({ token }))));

  test("deletes at Convex a team token the connection's own sign-in made", async () => {
    expect(await end(minted())).toBe(true);
    expect(cloud.live.has("convex-team-token-minted")).toBe(false);
  });

  test("leaves a token an installing app wrote, which may serve its other connections", async () => {
    expect(await end(credential)).toBe(true);
    expect(cloud.live.has(TOKEN)).toBe(true);
    expect(cloud.seen).toEqual([]);
  });

  test("counts a token Convex no longer takes as ended", async () => {
    const token = minted();
    cloud.live.delete(token.teamToken);
    expect(await end(token)).toBe(true);
  });

  test("fails while Convex won't delete the token, so the connection is kept to be ended again", async () => {
    cloud.maybeFailing = Option.some("delete_access_token");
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
  const fresh: ManagedCredential = { ...credential, serverName: "fresh", maybeServerUrl: Option.none() };
  interface Asked {
    readonly name: string;
    readonly hosting: typeof managed | { readonly kind: "selfHosted"; readonly url: string };
    readonly token: ManagedCredential;
  }
  const FRESH: Asked = { name: "fresh", hosting: managed, token: fresh };
  const create = ({ name, hosting, token } = FRESH) => run(system().resources.server.create({ ...call(token), spec: { name, hosting } }));

  test("is created as a project and production deployment in the team", async () => {
    expect(await create()).toEqual({ status: "ready", resource: { id: "fresh", name: "fresh", url: "https://d-fresh.convex.cloud", hosting: "managed" } });
    expect(cloud.projects.map(({ slug, team }) => ({ slug, team }))).toContainEqual({ slug: "fresh", team: TEAM });
  });
  test("is never adopted from a project already there, Jive's own server's included", async () => {
    expect(await create({ ...FRESH, name: "other", token: { ...fresh, serverName: "other" } })).toEqual({
      status: "refused",
      reason: expect.stringContaining("already has a project"),
    });
    expect(await create({ ...FRESH, name: "jive-server", token: { ...fresh, serverName: "jive-server" } })).toEqual({
      status: "refused",
      reason: expect.stringContaining("own server's project"),
    });
    expect(cloud.writes).toBe(0);
  });
  test("is not created when outside the connection's reach", async () => {
    expect(await run(system().resources.server.create({ ...call(fresh, ["other"]), spec: { name: "fresh", hosting: managed } }))).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "fresh"',
    });
    expect(cloud.writes).toBe(0);
  });
  test("is not created under another name than the connection's, in another region, for another team or self-hosted", async () => {
    expect(await create({ ...FRESH, name: "elsewhere" })).toMatchObject({ status: "refused" });
    expect(await create({ ...FRESH, hosting: { ...managed, region: "eu-west-1" } })).toMatchObject({ status: "refused" });
    expect(await create({ ...FRESH, hosting: { kind: "selfHosted", url: "https://own.example" } })).toMatchObject({ status: "refused" });
    expect(await create({ ...FRESH, token: { ...fresh, team: TEAM + 1 } })).toMatchObject({ status: "refused" });
    expect(cloud.writes).toBe(0);
  });
  test("whose project Convex names otherwise is refused, since no later call would find it", async () => {
    cloud.maybeOverride = Option.some({ path: "/create_project", answer: () => Response.json({ id: 9, slug: "fresh-2" }) });
    expect(await create()).toMatchObject({
      failed: { _tag: "SystemFailure", message: 'Convex could not create project "fresh": it was given another slug, and has the id 9' },
    });
    expect(cloud.deployments.map(({ name }) => name)).not.toContain("d-fresh");
  });
  test("is not created over one the connection already records", async () => {
    expect(await create({ ...FRESH, token: { ...fresh, maybeServerUrl: Option.some("https://d-fresh.convex.cloud") } })).toEqual({
      status: "refused",
      reason: "this connection already has a recorded production deployment",
    });
    expect(cloud.writes).toBe(0);
  });
  test("whose deployment could not be made says a person must remove the project, and is refused from then on", async () => {
    cloud.maybeFailing = Option.some("create_deployment");
    const answer = await create();
    expect(answer).toEqual({ status: "refused", reason: expect.stringContaining("A person must remove the project") });
    expect(JSON.stringify(answer)).not.toContain(LEAK);
    cloud.maybeFailing = Option.none();
    expect(await create()).toEqual({ status: "refused", reason: expect.stringContaining("already has a project") });
  });
  test("is read, resolved and listed only when it is the connection's and within reach", async () => {
    const get = (id: string, reach: ReadonlyArray<string> = ["acme"], parts: Readonly<Record<string, string>> = { name: id }) =>
      run(system().resources.server.get({ ...call(credential, reach), id, parts }));
    const expectedResource = { id: "acme", name: "acme", url: "https://d-acme.convex.cloud", hosting: "managed" };
    expect(await get("acme")).toEqual({ status: "found", resource: expectedResource });
    expect(await get("d-acme", ["acme"], {})).toEqual({ status: "found", resource: expectedResource });
    expect(await get("d-acme", ["*"], {})).toEqual({ status: "found", resource: expectedResource });
    expect(await get("acme", ["other"])).toEqual({
      failed: { _tag: "SystemFailure", message: 'the connection doesn\'t reach "acme"', maybeCode: Option.none() },
    });
    expect(await get("d-acme", ["other"], {})).toEqual({
      failed: { _tag: "SystemFailure", message: 'the connection doesn\'t reach "acme"', maybeCode: Option.none() },
    });
    for (const id of ["other", "jive-server", "nothing", "d-other"]) expect(await get(id)).toEqual({ status: "missing" });
    expect(await run(system().resources.server.resolve({ ...call(), name: "acme", parts: { name: "acme" } }))).toEqual({
      status: "resolved",
      immutableId: "d-acme",
    });
    expect(await run(system().resources.server.resolve({ ...call(credential, ["*"]), name: "other", parts: { name: "other" } }))).toEqual({
      status: "not_found",
    });
    expect(await run(system().resources.server.resolve({ ...call(credential, ["*"]), name: "jive-server", parts: { name: "jive-server" } }))).toEqual({
      status: "not_found",
    });
    expect(await run(system().resources.server.resolve({ ...call(credential, ["other"]), name: "acme", parts: { name: "acme" } }))).toEqual({
      failed: { _tag: "SystemFailure", message: 'the connection doesn\'t reach "acme"', maybeCode: Option.none() },
    });
    expect(await run(system().resources.server.list({ ...call(), parent: {} }))).toMatchObject([{ id: "acme" }]);
    expect(await run(system().resources.server.list({ ...call(credential, ["other"]), parent: {} }))).toEqual([]);
    expect(
      await run(system().resources.server.list({ ...call({ ...credential, serverName: "jive-server", maybeServerUrl: Option.none() }), parent: {} })),
    ).toEqual([]);
    cloud.projects = cloud.projects.filter(({ slug }) => slug !== "acme");
    expect(await run(system().resources.server.resolve({ ...call(), name: "acme", parts: { name: "acme" } }))).toEqual({ status: "not_found" });
  });
  test("is neither changed nor deleted by the connector, by name or deploymentName, and enforces reach", async () => {
    expect(await run(system().resources.server.update({ ...call(), id: "acme", parts: { name: "acme" }, changes: {} }))).toEqual({
      status: "refused",
      reason: "a server has nothing to change",
    });
    expect(await run(system().resources.server.update({ ...call(), id: "d-acme", parts: {}, changes: {} }))).toEqual({
      status: "refused",
      reason: "a server has nothing to change",
    });
    expect(await run(system().resources.server.update({ ...call(), id: "d-other", parts: {}, changes: {} }))).toEqual({ status: "missing" });
    expect(await run(system().resources.server.update({ ...call(credential, ["other"]), id: "d-acme", parts: {}, changes: {} }))).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(await run(system().resources.server.remove({ ...call(), id: "acme", parts: { name: "acme" } }))).toMatchObject({ status: "personNeeded" });
    expect(await run(system().resources.server.remove({ ...call(), id: "d-acme", parts: {} }))).toEqual({
      status: "personNeeded",
      reason: 'deleting the server "acme" deletes everything it holds, so a person does it',
      url: "https://dashboard.convex.dev",
    });
    expect(await run(system().resources.server.remove({ ...call(), id: "d-other", parts: {} }))).toEqual({ status: "missing" });
    expect(await run(system().resources.server.remove({ ...call(credential, ["other"]), id: "d-acme", parts: {} }))).toEqual({
      status: "refused",
      reason: 'the connection doesn\'t reach "acme"',
    });
    expect(cloud.writes).toBe(0);
  });
});
