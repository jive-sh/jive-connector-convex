# jive-connector-convex

A Jive connector for Convex. An organization signs in to its Convex team once, and Jive can then create the organization's server there and hand each deploy job a short-lived deploy key for it. The team token never leaves the component: it is sealed under the installing app's `CONNECTION_KEY`, and every use checks the caller's organization and grant first.

It implements `backendHost` from `jive-abstract-resource-provider-backend-host`. This provider offers `server` with the permissions `deploy` and `administer`.

## What it does

- **Deploy.** A deploy job with the `deploy` grant gets a key for its organization's recorded production deployment, in `CONVEX_DEPLOY_KEY`. The key expires after one hour and may only push code and run functions, internal ones included. A pinned grant must match that deployment's Convex name. The key is refused when the target is missing or has changed, when it is the installing app's own project, and for any job other than a deploy job.
- **Administer.** Creating the organization's managed server (a Convex project named after the organization, with a production deployment in `aws-us-east-1`) needs an `administer` grant. A project of that name already in the team is refused, never adopted. Removing a server is left to a person in the Convex dashboard, since it deletes everything the server holds.
- **Self-hosted servers** aren't created and get no key here: their admin key is the person's own.

## Install

Add the dependency and mount the component in your app's `convex/convex.config.ts`. The component's name is `backendHostConvex`, and its tables (`accountAdmission`, `connections`, `connectionUses`, `grants`) live under that name.

```ts
import { defineApp } from "convex/server";
import { v } from "convex/values";
import backendHostConvex from "jive-connector-convex/convex.config.js";

const app = defineApp({
  env: {
    CONNECTION_KEY: v.optional(v.string()),
    CONVEX_OAUTH_CLIENT_ID: v.optional(v.string()),
    CONVEX_OAUTH_CLIENT_SECRET: v.optional(v.string()),
    CONVEX_OAUTH_REDIRECT_URI: v.optional(v.string()),
  },
});
app.use(backendHostConvex, {
  name: "backendHostConvex",
  env: {
    CONNECTION_KEY: app.env.CONNECTION_KEY,
    CONVEX_OAUTH_CLIENT_ID: app.env.CONVEX_OAUTH_CLIENT_ID,
    CONVEX_OAUTH_CLIENT_SECRET: app.env.CONVEX_OAUTH_CLIENT_SECRET,
    CONVEX_OAUTH_REDIRECT_URI: app.env.CONVEX_OAUTH_REDIRECT_URI,
  },
});

export default app;
```

| Variable | What it is |
| --- | --- |
| `CONNECTION_KEY` | Seals each connection's credential. Unset, nothing connects and nothing is opened. |
| `CONVEX_OAUTH_CLIENT_ID`, `CONVEX_OAUTH_CLIENT_SECRET`, `CONVEX_OAUTH_REDIRECT_URI` | The installing server's Convex OAuth application. The redirect must be HTTPS and end in `/connectors/oauth/callback`. |
| `CONVEX_MANAGEMENT_API_URL` | Unset, Convex's own (`https://api.convex.dev/v1`). Tests point it at a fake on `127.0.0.1`; any other address must be HTTPS. |

The package root exports `convexIdentity` (the system and its sign-in steps), `convexOAuth` (the authorize page) and `credentialFor`.

## Sign-in: requested resources

A connector's page starts a new sign-in with every resource unchecked. Checking `server` requests both `deploy` and `administer`. The component's `connection.request({ requested })` previews the scopes and warning. The installing app opens the team authorization endpoint from `convexOAuth`, which uses the same plan as `credentialFor({ requested })`. Pass the same selection to `connection.connect` when the person returns.

Convex's OAuth applications offer two tokens and no finer scopes ([Convex: OAuth applications](https://docs.convex.dev/platform-apis/oauth-applications)): a team token, which can create projects and deployments and reach every project in the team, and a project token, which reaches one project. Either can do only what the team member who authorized it may do. `server` needs the team token: creating a server creates a project, and before minting a deploy key the connector looks up both the organization's project and the installing app's own, so that it never mints one for the app's own deployment.

| Requested | Convex is asked for | Warning |
| --- | --- | --- |
| `server` | `{ tokenScope: "team", authorizationEndpoint: "https://dashboard.convex.dev/oauth/authorize/team" }` | "Jive gets a token for the Convex team you choose: it can create projects and deployments there, and read and change the functions and data of every project in that team, as far as your own role allows. It keeps working until you revoke Jive's access in Convex." |

The connection holds the team token, its team ID, the organization's server name and recorded address, and the installing app's own project. After the OAuth exchange, the component checks the token's type and that the team holds the organization's recorded production deployment. Convex still applies the authorizing member's role to Management API calls.

## Moving from jive-connector-backend-host-convex

Replace `jive-connector-backend-host-convex` 0.1.3 with `jive-connector-convex` 0.1.0. Keep the `backendHostConvex` mount and its `CONNECTION_KEY` to retain its tables and sealed connections. The connector reads a pre-redesign connection as having `server` enabled.

An organization server built on `jive-abstract-organization`'s `installConnectors` changes:

- `package.json`: replace `"jive-connector-backend-host-convex": "0.1.3"` with `"jive-connector-convex": "0.1.0"`.
- `convex.config.ts`: `import backendHostConvex from "jive-connector-convex/convex.config.js"`. The `backendHostConvex` key in `installConnectors`'s `components` stays.
- `installed.ts`: `import { convexIdentity } from "jive-connector-convex"`. The entry `{ mount: "backendHostConvex", identity: convexIdentity }` stays.
- In `jive-sh-organization`, update the npm trusted-publishing target in `src/convex/npmTrustTargets.json` to the new package and repository names and retain its repository ID.

`@jive-sh/server` changes:

- `package.json`: the same dependency change.
- `convex/convex.config.ts`: `import backendHostConvex from "jive-connector-convex/convex.config.js"`. `app.use(backendHostConvex, { name: "backendHostConvex", ... })` stays.
- `convex/model/connectorIdentity.ts` and `convex/model/connectorSignInDrivers.ts`: import `convexIdentity` and `convexOAuth` from `"jive-connector-convex"`.
- `convex/model/convexServers.ts` records `"jive-connector-backend-host-convex"` as the implementation name of each organization's `convex-deployment` resource. That is a value stored in the server's rows, not an import, so the rename doesn't require changing it.

Regenerate the installing app's component API and update its lockfile. Forward the selection through the OAuth callback to `connection.connect`. The fixed legacy sign-in for a managed server can pass `[{ provider: "backend-host", resourceType: "server" }]`. For a replacement preview, pass the existing connection ID and organization in `connection.request({ requested, replacing })`.

## Development

The example app in `example/convex` installs the component. The `jive-connector` CLI from `jive-abstract-connector` builds the package and checks the generated Convex API against the backend-host contract. `bun test` exercises the grant checks and key issuance with an in-memory component and a fake Management API, and checks `credentialFor` for the supported resource selection.
