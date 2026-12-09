/** One resource type of one provider a person checked on the connector's page. `provider` is the kind: "backend-host". */
export interface RequestedResource {
  readonly provider: string;
  readonly resourceType: string;
}

/** Both the old team-token path and team OAuth grant this resource type. */
export const SERVER_RESOURCES = [{ provider: "backend-host", resourceType: "server" }] as const;

/**
 * Which Convex OAuth token a sign-in asks for. Convex offers two, and no finer scopes
 * (https://docs.convex.dev/platform-apis/oauth-applications):
 * - `team` (`/oauth/authorize/team`): creates projects and deployments, and reads and writes the data and functions of
 *   every project in the team;
 * - `project` (`/oauth/authorize/project`): creates deployments and reaches the data and functions of one project.
 * Either is limited to what the team member who authorized it may do.
 */
export type ConvexTokenScope = "team" | "project";

/** What Convex is asked for: the token's scope, and the dashboard page a person authorizes it on. */
export interface ConvexCredentialRequest {
  readonly tokenScope: ConvexTokenScope;
  readonly authorizationEndpoint: string;
}

export interface CredentialRequest {
  readonly request: ConvexCredentialRequest;
  /** What the new credential can do, in plain words, shown before the sign-in starts. */
  readonly warning: string;
}

export const teamTokenRequest = {
  tokenScope: "team",
  authorizationEndpoint: "https://dashboard.convex.dev/oauth/authorize/team",
} as const satisfies ConvexCredentialRequest;

/** Convex selects the token class via the authorization endpoint, with no OAuth scopes or extra parameters. */
export const teamOAuthScopes = [] as const;

/**
 * The narrowest Convex credential that covers every permission of the requested resource types. This connector offers
 * one type, `server` (deploy and administer), so every request it can be given is `server`, and the answer is always a
 * team token. A project token can't do the Management API calls `system.ts` makes for `server`:
 * - connecting, `create` and a deploy key each check that `GET /token_details` answers `teamToken`
 *   (`managementApi/impl.ts` `teamOfToken`), which a project token never does;
 * - administer (`create`): `POST /teams/{team}/create_project`, which only a team token may do;
 * - deploy (`get`, and a deploy job's key): `GET /teams/{team}/projects/{slug}` for the organization's project and for
 *   the installing app's own, so that a key is never made for the app's own deployment, then
 *   `POST /deployments/{name}/create_deploy_key`. A project token reaches only one project, so it can't make that check.
 */
export function credentialFor({ requested }: { readonly requested: ReadonlyArray<RequestedResource> }): CredentialRequest {
  const [server] = SERVER_RESOURCES;
  if (requested.length !== 1 || requested[0]?.provider !== server.provider || requested[0]?.resourceType !== server.resourceType) {
    throw new Error("select the Convex server resource to request a team token");
  }
  return {
    request: teamTokenRequest,
    warning:
      "Jive gets a token for the Convex team you choose: it can create projects and deployments there, and read and change the functions and data of every project in that team, as far as your own role allows. It keeps working until you revoke Jive's access in Convex.",
  };
}
