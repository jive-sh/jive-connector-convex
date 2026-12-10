/**
 * The OAuth client of Convex's own command line, as `npx convex login` uses it in convex 1.51.2. That release publishes
 * `src/cli/lib/login.ts` and `src/cli/lib/utils/utils.ts` exactly as they are at convex/convex-backend
 * 7501facb1c501f7a200cea0d8d706b35a688e1e5, which the links below name. It is a public client: no secret.
 * https://github.com/convex/convex-backend/blob/7501facb1c501f7a200cea0d8d706b35a688e1e5/npm-packages/convex/src/cli/lib/login.ts#L363-L364
 * https://github.com/convex/convex-backend/blob/7501facb1c501f7a200cea0d8d706b35a688e1e5/npm-packages/convex/src/cli/lib/login.ts#L397-L401
 */
export const OAUTH_CLIENT_ID = "HFtA247jp9iNs08NTLIB7JsNPMmRIyfi";

/**
 * Convex's sign-in server. The CLI finds its device and token endpoints in the server's OpenID discovery document,
 * and so does the component.
 * https://github.com/convex/convex-backend/blob/7501facb1c501f7a200cea0d8d706b35a688e1e5/npm-packages/convex/src/cli/lib/login.ts#L386-L395
 */
export const CONVEX_AUTH_URL = "https://auth.convex.dev";

/** Where an OpenID provider lists its endpoints, under its issuer (OpenID Connect Discovery 1.0, section 4). */
export const DISCOVERY_PATH = "/.well-known/openid-configuration";

/**
 * RFC 8628's device grant, which the CLI signs in by: it asks for a device code, shows the person Convex's page and the
 * code, and polls the token endpoint until the person approves or the code expires.
 * https://github.com/convex/convex-backend/blob/7501facb1c501f7a200cea0d8d706b35a688e1e5/npm-packages/convex/src/cli/lib/login.ts#L105-L233
 */
export const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/**
 * What the device request asks for. The CLI names no scope, so the openid-client 5.7.1 it bundles sends its default:
 * `openid` alone, without the `offline_access` that asks for a refresh token. The device's token is spent at once, so
 * nothing refreshes it.
 * https://github.com/panva/openid-client/blob/81c48ef33e10b42caa3a3d33349172a9904fb999/lib/client.js#L81-L88
 */
export const DEVICE_SCOPE = "openid";

/**
 * Where the CLI spends the device's access token: once, on a personal access token from Convex's Management API. The
 * CLI deletes a personal access token by sending it as its own `id`.
 * https://github.com/convex/convex-backend/blob/7501facb1c501f7a200cea0d8d706b35a688e1e5/npm-packages/convex/src/cli/lib/login.ts#L426-L447
 * https://github.com/convex/convex-backend/blob/7501facb1c501f7a200cea0d8d706b35a688e1e5/npm-packages/convex/src/cli/lib/login.ts#L459-L463
 * https://github.com/convex/convex-backend/blob/7501facb1c501f7a200cea0d8d706b35a688e1e5/npm-packages/convex/src/cli/lib/utils/utils.ts#L36-L40
 */
export const PERSONAL_ACCESS_TOKEN_PATHS = {
  create: "/create_personal_access_token",
  delete: "/delete_personal_access_token",
} as const;
