import { defineConnector } from "jive-abstract-connector";
import { backendHost } from "jive-abstract-resource-provider-backend-host";
import type { ManagedCredential } from "./managedCredential";
import { CONVEX_MANAGEMENT_API_URL } from "./managementApi/impl";
import { convexSystem } from "./system";

/** Convex's Management API, or a test's on this machine: the team token is sent nowhere else in the clear. */
function managementApiUrl(): string {
  const url = process.env["CONVEX_MANAGEMENT_API_URL"] ?? CONVEX_MANAGEMENT_API_URL;
  if (!/^https:\/\//.test(url) && !/^http:\/\/127\.0\.0\.1:\d+(\/|$)/.test(url)) throw new Error("CONVEX_MANAGEMENT_API_URL is neither HTTPS nor on this machine");
  return url;
}

/** The system's code is in system.ts; the functions are in connection.ts and one file per resource type. */
export const connector: ReturnType<typeof defineConnector<readonly [typeof backendHost], ManagedCredential>> = defineConnector({
  providers: [backendHost],
  system: convexSystem({ managementApiUrl }),
});
