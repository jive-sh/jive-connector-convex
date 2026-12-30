import { CONVEX_ACCOUNT_OPTION_ID, CONVEX_DEPLOYMENT_KEY_OPTION_ID } from "../identity";

/** One resource type of one provider a person checked on the connector's page. `provider` is the kind: "backend-host". */
export interface RequestedResource {
  readonly provider: string;
  readonly resourceType: string;
}

/** Both sign-in methods serve the same resource type. */
export const SERVER_RESOURCES = [{ provider: "backend-host", resourceType: "server" }] as const;

export type ConvexTokenScope = "team" | "project" | "deployment";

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

interface ResourceSelection {
  readonly requested: ReadonlyArray<RequestedResource>;
}

export function credentialFor(input: ResourceSelection | (ResourceSelection & { readonly method: string })): CredentialRequest {
  const { requested } = input;
  const method = "method" in input ? input.method : CONVEX_ACCOUNT_OPTION_ID;
  const [server] = SERVER_RESOURCES;
  const isServer = ({ provider, resourceType }: RequestedResource): boolean => provider === server.provider && resourceType === server.resourceType;
  if (requested.length !== 1 || !requested.every(isServer)) {
    throw new Error("select the Convex server resource to connect");
  }
  if (method === CONVEX_DEPLOYMENT_KEY_OPTION_ID) {
    return {
      request: { tokenScope: "deployment" },
      warning:
        "Jive stores this key for one Convex deployment. Authorized deploy jobs receive the same key with all its permissions, which can include reading and changing data. Disconnecting removes it from Jive. Revoke or rotate it in Convex to stop anyone who already has it from using it.",
    };
  }
  if (method !== CONVEX_ACCOUNT_OPTION_ID) throw new Error("Choose a Convex sign-in method.");
  return {
    request: teamTokenRequest,
    warning:
      "Jive gets a token for the Convex team that holds this organization's server: it can create projects and deployments there, and read and change the functions and data of every project in that team, as far as your own role allows. It doesn't expire; it ends when you disconnect Convex in Jive or delete the token in the team's settings in Convex. Convex's page will name the Convex CLI: Jive signs in as Convex's own command line.",
  };
}
