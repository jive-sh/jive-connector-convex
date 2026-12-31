import { describe, expect, test } from "bun:test";
import { backendHost } from "jive-resource-provider-backend-host";
import { convexIdentity, credentialFor } from "../src/client";
import type { RequestedResource } from "../src/component/credential";

/**
 * Every non-empty selection of the resource types this connector offers. It implements `backendHost` alone, whose only
 * type is `server`, so there is one.
 */
const server: RequestedResource = { provider: "backend-host", resourceType: "server" };
const selections: ReadonlyArray<{ readonly name: string; readonly requested: ReadonlyArray<RequestedResource> }> = [{ name: "server", requested: [server] }];

describe("credentialFor", () => {
  test("requires exactly the offered server before requesting a team token", () => {
    for (const requested of [[], [server, server], [{ ...server, provider: "other" }], [{ ...server, resourceType: "deployment" }]]) {
      expect(() => credentialFor({ requested })).toThrow();
    }
  });

  test("the selections cover every resource type the connector offers", () => {
    expect(selections.flatMap(({ requested }) => requested.map(({ resourceType }) => resourceType))).toEqual(Object.keys(backendHost.resourceTypes));
  });

  test.each(selections)("asks for a team token for $name, and warns what it can do, how it ends, and whose page approves it", ({ requested }) => {
    const { request, warning } = credentialFor({ requested });
    expect(request).toEqual({ tokenScope: "team" });
    expect(warning).toBe(
      "Jive gets a token for the Convex team that holds this organization's server: it can create projects and deployments there, and read and change the functions and data of every project in that team, as far as your own role allows. It doesn't expire; it ends when you disconnect Convex in Jive or delete the token in the team's settings in Convex. Convex's page will name the Convex CLI: Jive signs in as Convex's own command line.",
    );
  });
});

test("deployment keys cover only one server and remain valid after disconnect", () => {
  const { request, warning } = credentialFor({ requested: [server], method: "deployment-key" });
  expect(request).toEqual({ tokenScope: "deployment" });
  expect(warning).toContain("one Convex deployment");
  expect(warning).toContain("same key");
  expect(warning).toContain("Revoke or rotate");
  expect(() => credentialFor({ requested: [server], method: "unknown" })).toThrow();
});

test("Convex offers an account or the key of one deployment", () => {
  expect(convexIdentity).toEqual({
    system: "convex",
    name: "Convex",
    signIn: {
      _tag: "Options",
      options: [
        {
          id: "convex-account",
          label: "Convex account",
          description: "Sign in with your Convex account via device authorization (OAuth)",
          canonicalType: "team",
          declaration: { signInHost: "dashboard.convex.dev", inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] },
        },
        {
          id: "deployment-key",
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
  });
});
