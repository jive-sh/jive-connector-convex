import { describe, expect, test } from "bun:test";
import { backendHost } from "jive-abstract-resource-provider-backend-host";
import { convexOAuth, credentialFor } from "../src/client";
import type { RequestedResource } from "../src/component/credential";

/**
 * Every non-empty selection of the resource types this connector offers. It implements `backendHost` alone, whose only
 * type is `server`, so there is one.
 */
const selections: ReadonlyArray<{ readonly name: string; readonly requested: ReadonlyArray<RequestedResource> }> = [
  { name: "server", requested: [{ provider: "backend-host", resourceType: "server" }] },
];

describe("credentialFor", () => {
  test("requires exactly the offered server before requesting a team token", () => {
    const server = selections[0]!.requested[0]!;
    for (const requested of [[], [server, server], [{ ...server, provider: "other" }], [{ ...server, resourceType: "deployment" }]]) {
      expect(() => credentialFor({ requested })).toThrow();
    }
  });

  test("the selections cover every resource type the connector offers", () => {
    expect(selections.flatMap(({ requested }) => requested.map(({ resourceType }) => resourceType))).toEqual(Object.keys(backendHost.resourceTypes));
  });

  test.each(selections)("asks for a team token for $name, on the page today's sign-in opens", ({ requested }) => {
    const { request, warning } = credentialFor({ requested });
    expect(request).toEqual({ tokenScope: "team", authorizationEndpoint: "https://dashboard.convex.dev/oauth/authorize/team" });
    expect(request.authorizationEndpoint).toBe(convexOAuth.authorizationEndpoint);
    expect(warning).toBe(
      "Jive gets a token for the Convex team you choose: it can create projects and deployments there, and read and change the functions and data of every project in that team, as far as your own role allows. It keeps working until you revoke Jive's access in Convex.",
    );
  });
});
