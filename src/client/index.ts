import { teamOAuthScopes, teamTokenRequest } from "../component/credential";

export { credentialFor, type ConvexCredentialRequest, type ConvexTokenScope, type CredentialRequest, type RequestedResource } from "../component/credential";

/** The OAuth client is configured by the installing Jive server. */
export const convexIdentity = {
  system: "convex", name: "Convex", connectHosts: [],
  connect: { inputs: [], steps: [{ kind: "oauth-pkce" }, { kind: "done" }] },
} as const;

export const convexOAuth = { authorizationEndpoint: teamTokenRequest.authorizationEndpoint, scopes: teamOAuthScopes } as const;
