/** One resource type of one provider a person checked on the connector's page. `provider` is the kind: "backend-host". */
export interface RequestedResource {
  readonly provider: string;
  readonly resourceType: string;
}

/** The resource types a team token of the team that holds the organization's server serves. */
export const SERVER_RESOURCES = [{ provider: "backend-host", resourceType: "server" }] as const;

/**
 * Which Convex token a connection holds, by what it reaches: a `team` token reaches every project in one team, and a
 * `project` token one project. Convex's Management API takes both (`securitySchemes` in
 * https://api.convex.dev/v1/openapi.json). Either can do only what the team member it was made for may do.
 */
export type ConvexTokenScope = "team" | "project";

/** What Convex is asked for: the scope of the token a connection holds. */
export interface ConvexCredentialRequest {
  readonly tokenScope: ConvexTokenScope;
}

export interface CredentialRequest {
  readonly request: ConvexCredentialRequest;
  /** What the new credential can do, in plain words, shown before the sign-in starts. */
  readonly warning: string;
}

export const teamTokenRequest = { tokenScope: "team" } as const satisfies ConvexCredentialRequest;

/**
 * The narrowest Convex credential that covers every permission of the requested resource types. This connector offers
 * one type, `server` (deploy and administer), so every request it can be given is `server`, and the answer is always a
 * team token. A project token can't do the Management API calls `system.ts` makes for `server`:
 * - connecting, `create` and a deploy key each check that `GET /token_details` answers `teamToken`
 *   (`managementApi/impl.ts` `teamOfToken`), which a project token never does;
 * - administer (`create`): `POST /teams/{team}/create_project`, which only a team token may do;
 * - deploy (`get`, and a deploy job's key): `GET /teams/{team}/projects/{slug}` for the organization's project and for
 *   Jive's own server's project, so that a key is never made for Jive's own deployment, then
 *   `POST /deployments/{name}/create_deploy_key`. A project token reaches only one project, so it can't make that check.
 */
export function credentialFor({ requested }: { readonly requested: ReadonlyArray<RequestedResource> }): CredentialRequest {
  const [server] = SERVER_RESOURCES;
  const isServer = ({ provider, resourceType }: RequestedResource): boolean => provider === server.provider && resourceType === server.resourceType;
  if (requested.length !== 1 || !requested.every(isServer)) {
    throw new Error("select the Convex server resource to request a team token");
  }
  return {
    request: teamTokenRequest,
    warning:
      "Jive gets a token for the Convex team that holds this organization's server: it can create projects and deployments there, and read and change the functions and data of every project in that team, as far as your own role allows. It doesn't expire; it ends when you disconnect Convex in Jive or delete the token in the team's settings in Convex. Convex's page will name the Convex CLI: Jive signs in as Convex's own command line.",
  };
}
