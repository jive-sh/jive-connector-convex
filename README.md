# jive-connector-convex

Connect a Jive organization to its own Convex server with a deployment key, or sign in with a Convex account to manage projects in a team. The component seals the credential under the installing server's `CONNECTION_KEY` and checks the caller's organization and grants before issuing a deploy key.

It implements `backendHost` from `jive-resource-provider-backend-host`. This provider provides `server` with the permissions `deploy` and `administer`. Organization servers built on `jive-abstract-organization` install it under the mount name `backendHostConvex`.

A Jive workflow declares a named `server` and the permissions it needs. Its organization binds the name to a server on its own Convex connector. Only a CI deploy job with a separate `deploy` grant can obtain a deploy key.

## What it does

- **Deploy with a Convex account.** A deploy job with the `deploy` grant gets a key for its organization's recorded production deployment, in `CONVEX_DEPLOY_KEY`. The key expires after one hour and may only push code and run functions, internal ones included. A pinned grant must match that deployment's Convex name. The key is refused when the target is missing or has changed, when it is Jive's own server's project, and for any job other than a deploy job.
- **Administer.** Creating the organization's managed server (a Convex project named after the organization, with a production deployment in `aws-us-east-1`) needs an `administer` grant. A project of that name already in the team is refused, never adopted. A connection made by the device sign-in already records its server, so creating one there is refused. Removing a server is left to a person in the Convex dashboard, since it deletes everything the server holds.
- **Deploy with a deployment key.** A deploy job with the `deploy` grant for the connected server receives the stored key in `CONVEX_DEPLOY_KEY`, with all its permissions and no expiry set by Jive. A pinned grant must include the deployment name. This connection cannot create projects.
- **Deployment usage (`usage:teamUsage`).** With a deployment key, the component queries only the connected server and omits the team ID. With a team token, it reads current-month Convex usage (`GET <deploymentUrl>/api/v1/get_current_usage`) across every cloud deployment in the connected Convex team (`GET /v1/teams/{team}/projects` and `GET /v1/teams/{team}/list_deployments`) while keeping the Convex team access token sealed inside the component. Returns `deployment`, `project`, `organization`, `environment`, and either measured metrics or per-deployment `unavailable` status so one unreachable deployment never blocks the rest.

## Install

Add the dependency and mount the component in your app's `convex/convex.config.ts`. The component's name is `backendHostConvex`, and its tables (`accountAdmission`, `connections`, `connectionUses`, `deviceSignIns`, `grants`) live under that name.

```ts
import { defineApp } from "convex/server";
import { v } from "convex/values";
import backendHostConvex from "jive-connector-convex/convex.config.js";

const app = defineApp({ env: { CONNECTION_KEY: v.optional(v.string()) } });
app.use(backendHostConvex, { name: "backendHostConvex", env: { CONNECTION_KEY: app.env.CONNECTION_KEY } });

export default app;
```

| Variable | What it is |
| --- | --- |
| `CONNECTION_KEY` | Seals each connection's credential, as `<version>:<base64 of 32 random bytes>`. Unset, nothing connects and nothing is opened. |
| `CONVEX_MANAGEMENT_API_URL` | Unset, Convex's Management API (`https://api.convex.dev/v1`). Tests point it at a fake on `127.0.0.1`; any other address must be HTTPS. |
| `CONVEX_AUTH_URL` | Unset, Convex's sign-in server (`https://auth.convex.dev`). Tests point it at a fake on `127.0.0.1`; any other address must be HTTPS. |

The package root exports `convexIdentity`, `CONVEX_ACCOUNT_OPTION_ID`, `CONVEX_DEPLOYMENT_KEY_OPTION_ID`, `credentialFor` and the `DeploymentKeyCredential` type. An organization server lists it in `installed.ts` as `{ mount: "backendHostConvex", identity: convexIdentity, requestedResources: true }`.

## Connect Convex

Use `connection.options({})` to list the methods. Pass the selected `method` and `requested: [{ provider: "backend-host", resourceType: "server" }]` to `connection.request` for the warning and to the matching sign-in below. Existing connections without a stored method appear as `convex-account`.

### Deployment key

Choose `deployment-key` for one managed or self-hosted deployment. The installing app calls `connection.connect` directly with these arguments. It obtains the key from the owner or a trusted provisioning service and keeps it out of logs.

```ts
{
  organization,
  reach: [organization],
  method: "deployment-key",
  requested: [{ provider: "backend-host", resourceType: "server" }],
  blob: JSON.stringify({ "server-url": serverUrl, "deploy-key": deployKey }),
}
```

The server URL must be an HTTPS origin or `http://127.0.0.1:<port>`. The connector checks the key with [Convex's list environment variables endpoint](https://docs.convex.dev/deployment-api/list-environment-variables) and discards the values. A key without permission to list environment variables fails this check. No device code or poll is needed.

The server name defaults to the organization. For a Convex Cloud URL, the deployment name is the first hostname label. For a custom origin, a cloud deploy key identifies the deployment. With a self-hosted admin key, the default is the host including any port. An installer that already knows the server and deployment names can instead pass `blob: JSON.stringify({ kind: "deployment-key", deployKey, serverName, deploymentName, serverUrl, hosting })`, where `hosting` is `"managed"` or `"selfHosted"`. Set `reach` to `[serverName]` and use `servers.get` with that name.

Disconnecting removes the connection without revoking the external key. Revoke or rotate the key in Convex to stop jobs that already received a copy from reusing it.

### Convex account

The sign-in is the Convex CLI's own: [RFC 8628's device grant](https://datatracker.ietf.org/doc/html/rfc8628) against Convex's sign-in server, as the CLI's public client, which has no secret ([convex 1.51.2's `login.ts`](https://github.com/convex/convex-backend/blob/7501facb1c501f7a200cea0d8d706b35a688e1e5/npm-packages/convex/src/cli/lib/login.ts#L363-L401)). Nobody registers or installs an OAuth app.

What the owner sees and clicks:

1. On the organization's Convex connector page, the owner checks **Servers** and reads the warning: "Jive gets a token for the Convex team that holds this organization's server: it can create projects and deployments there, and read and change the functions and data of every project in that team, as far as your own role allows. It doesn't expire; it ends when you disconnect Convex in Jive or delete the token in the team's settings in Convex. Convex's page will name the Convex CLI: Jive signs in as Convex's own command line."
2. The page shows a code and a link to Convex's approval page on `https://auth.convex.dev`, with the code already filled in. The owner opens the link, signs in to Convex if they aren't already, and approves the request. The request comes from the Convex CLI's client, which Jive signs in with, so any app Convex's page names is the Convex CLI, never Jive.
3. The connector page shows Convex connected, as "Convex team" and the team's ID.

What the component does after the owner approves, before anything is stored:

1. It spends the device sign-in's access token once, on a personal access token for the owner's Convex account. That token can reach every team the owner is in, so Jive keeps it only for the next two steps, and asks Convex to end it 35 minutes later in any case.
2. With the personal token, it finds the team that holds the organization's server: Convex's Management API answers the server's project, and the project's team.
3. With the personal token, it makes a team access token for that team alone, with no expiry.
4. It deletes the personal token. It does this whether or not the team token was made. If Convex won't delete the personal token, the sign-in is refused and the team token is deleted too.
5. It checks the team token the way every later call does: Convex calls it a team token of that team, and the team holds the organization's project whose production deployment is the organization's server. If either check fails, it deletes the team token and refuses the sign-in.

What Jive holds afterwards: one team access token for that one team, sealed, and the server it serves. It holds no personal token and no refresh token. Convex keeps the token among the team's access tokens, named `jive-<organization>-<random id>`. It ends in any of three ways:

- disconnecting Convex in Jive deletes it at Convex;
- signing in again replaces it and deletes the one it replaced;
- deleting it in Convex's team settings ends it for Jive too.

### Which server a connection serves

The organization's server is the Convex deployment the component runs on. Convex gives every function, a component's included, that deployment's address in `CONVEX_CLOUD_URL`, so no person types it. The server's name is the organization's name: a server's ID is its organization's name, which is also its project's slug on a server Jive manages. A cloud deployment's name is the first part of its address (`happy-otter-123` in `https://happy-otter-123.convex.cloud`), which is how the component finds the deployment's team. The project of Jive's own server, `jive-server`, is never treated as an organization's.

### When the sign-in is refused

A sign-in the owner declines on Convex's page says "the sign-in was declined on Convex's page", and one nobody approves before Convex's code runs out shows as expired. Start again to retry either. Every other refusal reads `connecting failed:` and one of these reasons:

| Reason | What happened |
| --- | --- |
| this organization's server isn't a deployment in Convex's cloud | The server's address isn't a `.convex.cloud` deployment's: the server is self-hosted, or its deployment overrides `CONVEX_CLOUD_URL` with a custom domain ([Convex: Custom Domains](https://docs.convex.dev/production/custom-domains)). |
| the Convex account that signed in can't see this organization's server | The account that approved isn't in the team that holds the server. Approve with an account in that team. |
| Convex didn't make a team access token for the team that holds this organization's server | Convex refused to make the token, for example because the account may not make team access tokens. |
| Convex didn't delete the personal access token the sign-in made, so the sign-in was ended; Convex ends that token 35 minutes after it was made | Nothing is stored. Start again later. |
| the Convex team that holds this organization's server doesn't hold it as the production deployment of the organization's project | The server's deployment belongs to another project, or isn't that project's production deployment. |
| Jive's own server's project is no organization's | The sign-in was for Jive's own server. |

### Account status

`connection.forOrganization` answers each account's `status`: `Connected` or `SignInExpired`. A sign-in expires when Convex answers a call with HTTP 401, which [Convex's own CLI](https://github.com/get-convex/convex-js/blob/main/src/cli/lib/utils/utils.ts) answers by asking for a new sign-in. The person signs in again to clear it. A missing permission (403), a rate limit, an outage or a timeout changes nothing. The status changes when a call finds out: nothing asks Convex on a schedule.

### Call the component directly

For a Convex account, start the sign-in with `deviceSignIn.start({ owner, organization, requested, method: "convex-account" })` and show the returned page and code. Then call `deviceSignIn.poll({ owner, requestId, organization, uses })` at the returned interval, with `uses` naming the organization. The connection reaches the organization's one server whatever reach `uses` gives. A successful poll returns the connection ID.

## Moving to 0.2.0

0.2.0 replaces the redirect sign-in through a Convex OAuth app with the device sign-in above.

- `convexIdentity` signs in by `device-code`, so organization servers on `jive-abstract-organization` 0.22.3 run the sign-in with no change. It no longer has `connectHosts`.
- The `convexOAuth` export is gone, and so are the component's `CONVEX_OAUTH_CLIENT_ID`, `CONVEX_OAUTH_CLIENT_SECRET` and `CONVEX_OAUTH_REDIRECT_URI` variables. Stop passing them in `app.use`.
- The component adds the `deviceSignIns` table. Existing connections, grants and their sealed credentials stay as they are, and a credential sealed before 0.2.0 is never deleted at Convex when its connection ends.
- From `jive-connector-backend-host-convex` 0.1.3, replace the dependency and the imports with `jive-connector-convex` 0.2.1, and keep the `backendHostConvex` mount and its `CONNECTION_KEY`. A connection made before the redesign reads as having `server` enabled.
- Jive's own server signed in through `convexOAuth`, which 0.2.0 doesn't have: a Convex connection belongs on the organization's own server.

## Development

The example app in `example/convex` installs the component. The `jive-connector` CLI from `jive-abstract-connector` builds the package and checks the generated Convex API against the backend-host contract. `bun run jive:cicd:audit` type-checks, tests, lints and format-checks the package with [the settings every Jive package shares](https://github.com/jive-sh/jive-abstract-library#the-shared-lint-and-format-settings), which ban `null` and `undefined`: what may be absent is an `Option`. `bun test` runs the component on an in-memory Convex against a fake Convex on `127.0.0.1`. The fake's discovery document is the one `https://auth.convex.dev` returned on 2026-12-10; its other answers follow [Convex's Management API spec](https://api.convex.dev/v1/openapi.json) and RFC 8628. The tests cover the grant checks, key issuance, `credentialFor`, the device sign-in and its refusals, and ending a connection. The sign-in hasn't been run against Convex itself yet.
