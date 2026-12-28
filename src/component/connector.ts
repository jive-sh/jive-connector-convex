import { Option } from "effect";
import { defineConnector } from "jive-abstract-connector";
import { backendHost } from "jive-resource-provider-backend-host";
import { CONVEX_AUTH_URL } from "../oauth-app";
import type { ManagedCredential } from "./managedCredential";
import { CONVEX_MANAGEMENT_API_URL } from "./managementApi/impl";
import { convexSystem } from "./system";

/** Convex's own address, or a test's on this machine: a token or device code is sent nowhere else in the clear. */
function addressOf(variable: "CONVEX_MANAGEMENT_API_URL" | "CONVEX_AUTH_URL", convexOwn: string): string {
  const url = Option.getOrElse(Option.fromUndefinedOr(process.env[variable]), () => convexOwn);
  if (!/^https:\/\//.test(url) && !/^http:\/\/127\.0\.0\.1:\d+(\/|$)/.test(url)) throw new Error(`${variable} is neither HTTPS nor on this machine`);
  return url;
}

/** Convex's Management API URL, validated as HTTPS or 127.0.0.1. */
export const configuredManagementApiUrl = (): string => addressOf("CONVEX_MANAGEMENT_API_URL", CONVEX_MANAGEMENT_API_URL);

const convex = convexSystem({
  managementApiUrl: configuredManagementApiUrl,
  authUrl: () => addressOf("CONVEX_AUTH_URL", CONVEX_AUTH_URL),
});

/** Starts the Convex CLI's device sign-in, for `deviceSignIn.ts`. */
export const startConvexDevice = convex.startDevice;

/** The system's code is in system.ts; the functions are in connection.ts, deviceSignIn.ts and one file per resource type. */
export const connector: ReturnType<typeof defineConnector<readonly [typeof backendHost], ManagedCredential>> = defineConnector({
  providers: [backendHost],
  system: convex,
  requireAccountActivation: () => false,
});
