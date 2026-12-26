import type { ConnectorIdentity } from "jive-abstract-connector";

/** Convex as an organization's server lists it: the Convex CLI's device sign-in, run through this component's `deviceSignIn`, then done. */
export const convexIdentity = {
  system: "convex",
  name: "Convex",
  signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } },
  reach: "account",
  passkeySites: [],
} as const satisfies ConnectorIdentity;
