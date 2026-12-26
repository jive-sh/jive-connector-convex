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

test("Convex signs in by a device code, then is done", () => {
  expect(convexIdentity).toEqual({
    system: "convex",
    name: "Convex",
    signIn: { _tag: "Offered", declaration: { inputs: [], steps: [{ kind: "device-code" }, { kind: "done" }] } },
    reach: "account",
    passkeySites: [],
  });
});
