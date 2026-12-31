import type { ConnectorIdentity } from "jive-abstract-connector";

export const CONVEX_ACCOUNT_OPTION_ID = "convex-account";
export const CONVEX_DEPLOYMENT_KEY_OPTION_ID = "deployment-key";
export const convexIdentity = {
  system: "convex",
  name: "Convex",
  signIn: {
    _tag: "Options",
    options: [
      {
        id: CONVEX_ACCOUNT_OPTION_ID,
        label: "Convex account",
        description: "Sign in with your Convex account via device authorization (OAuth)",
        canonicalType: "team",
        declaration: { signInHost: "dashboard.convex.dev", inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
      },
      {
        id: CONVEX_DEPLOYMENT_KEY_OPTION_ID,
        label: "Deployment key",
        description: "Connect directly to one Convex deployment using its deploy key or admin key",
        canonicalType: "deployment-key",
        declaration: {
          inputs: [
            { name: "server-url", input: { _tag: "FreeText" } },
            { name: "deploy-key", input: { _tag: "FreeText" } },
          ],
          steps: [{ kind: "done" }],
        },
      },
    ],
  },
  reach: "account",
  passkeySites: [],
} as const satisfies ConnectorIdentity;
