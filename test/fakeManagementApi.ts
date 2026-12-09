/** Convex's Management API as these tests serve it, on this machine only: nothing here reaches Convex. */

export const TEAM = 4242;
export const TOKEN = "convex-team-test-token";
/** What the fake's failures say, which no answer of the connector's may repeat. */
export const LEAK = "internal detail of Convex's";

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

export const cloud = {
  projects: [] as Array<Project>,
  deployments: [] as Array<Deployment>,
  deployKeys: [] as Array<MintedKey>,
  /** Part of a path whose calls are answered with an error. */
  failing: undefined as string | undefined,
  notJson: false,
  projectToken: false,
  /** How many calls would have changed something. */
  writes: 0,
};

const addServer = (slug: string, id: number) => {
  cloud.projects.push({ id, slug, team: TEAM });
  cloud.deployments.push({ projectId: id, name: `d-${slug}`, deploymentType: "prod", deploymentUrl: `https://${slug}.convex.cloud`, kind: "cloud" });
};

/** The installing app's own project, as in production, and two organizations' servers. */
export function resetCloud(): void {
  Object.assign(cloud, { projects: [], deployments: [], deployKeys: [], failing: undefined, notJson: false, projectToken: false, writes: 0 });
  addServer("jive-server", 1);
  addServer("acme", 2);
  addServer("other", 3);
}

export const serveManagementApi = () => Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/oauth/token") {
      const data = new URLSearchParams(await request.text());
      if (data.get("client_id") !== "fixture-app" || data.get("client_secret") !== "fixture-only"
        || data.get("code") !== "fixture-code" || data.get("code_verifier") !== "v".repeat(43)) return new Response(null, { status: 400 });
      return Response.json({ access_token: TOKEN, token_type: "bearer" });
    }
    if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) return Response.json({ message: LEAK }, { status: 401 });
    if (cloud.notJson) return new Response(`<html>${LEAK}</html>`);
    if (cloud.failing !== undefined && path.includes(cloud.failing)) return Response.json({ message: LEAK }, { status: 500 });
    if (path === "/token_details") return Response.json(cloud.projectToken
      ? { type: "projectToken", projectId: 2 }
      : { type: "teamToken", teamId: TEAM });
    const found = path.match(/^\/teams\/(\d+)\/projects\/([^/]+)$/);
    if (found !== null) {
      const project = cloud.projects.find(({ team, slug }) => String(team) === found[1] && slug === decodeURIComponent(found[2]!));
      return project === undefined ? new Response("{}", { status: 404 }) : Response.json(project);
    }
    const listed = path.match(/^\/projects\/(\d+)\/list_deployments$/);
    if (listed !== null) return Response.json(cloud.deployments.filter(({ projectId }) => String(projectId) === listed[1]));
    cloud.writes += 1;
    const body: any = await request.json();
    if (path === `/teams/${TEAM}/create_project`) {
      const project = { id: cloud.projects.length + 100, slug: String(body.projectName), team: TEAM };
      cloud.projects.push(project);
      return Response.json(project);
    }
    const creating = path.match(/^\/projects\/(\d+)\/create_deployment$/);
    if (creating !== null) {
      const { slug } = cloud.projects.find(({ id }) => String(id) === creating[1])!;
      const deployment = { projectId: Number(creating[1]), name: `d-${slug}`, deploymentType: "prod", deploymentUrl: `https://${slug}.convex.cloud`, kind: "cloud" };
      cloud.deployments.push(deployment);
      return Response.json(deployment);
    }
    const minting = path.match(/^\/deployments\/([^/]+)\/create_deploy_key$/);
    if (minting !== null) {
      cloud.deployKeys.push({ deployment: minting[1]!, ...body });
      return Response.json({ deployKey: `prod:${minting[1]}|key-${cloud.deployKeys.length}` });
    }
    return new Response("{}", { status: 404 });
  },
});
