import { Option, Schema } from "effect";
import { backendHost } from "jive-resource-provider-backend-host";
import { CONVEX_DEPLOYMENT_KEY_OPTION_ID } from "../identity";
import { deploymentNameOf } from "./signIn";

/**
 * What a connection seals: a Convex team access token, and the one server it may be used for. Only the component writes
 * the server, from its own deployment, or the app that installs it from its own records; never a caller. So a token
 * opened from one organization's connection can't be turned on another's project, or on Jive's own server.
 */
export interface ManagedCredential {
  readonly teamToken: string;
  readonly team: number;
  /** The organization's server, whose name is its project's slug. */
  readonly serverName: string;
  /** The address recorded for that server; none until it exists. */
  readonly maybeServerUrl: Option.Option<string>;
  /** The project of Jive's own server in that team, which no organization's server is ever in. */
  readonly ownProject: string;
  /**
   * Whether this connection's own device sign-in made the team token, so ending the connection deletes it at Convex.
   * A token an installing app wrote from its own records may serve its other connections, so it is never deleted here.
   */
  readonly endable: boolean;
}

const DeploymentKeyCredential = Schema.Struct({
  kind: Schema.Literal(CONVEX_DEPLOYMENT_KEY_OPTION_ID),
  deployKey: Schema.NonEmptyString,
  serverName: Schema.NonEmptyString,
  deploymentName: Schema.NonEmptyString,
  serverUrl: Schema.NonEmptyString,
  hosting: Schema.Literals(["managed", "selfHosted"]),
});
export type DeploymentKeyCredential = typeof DeploymentKeyCredential.Type;
export type ConvexCredential = ManagedCredential | DeploymentKeyCredential;

export const isDeploymentKey = (credential: ConvexCredential): credential is DeploymentKeyCredential => "kind" in credential;

const DeploymentInputs = Schema.Struct({ "server-url": Schema.NonEmptyString, "deploy-key": Schema.NonEmptyString });
const decodeInputs = Schema.decodeUnknownOption(Schema.fromJsonString(DeploymentInputs), { onExcessProperty: "error" });
const decodeDeployment = Schema.decodeUnknownOption(Schema.fromJsonString(DeploymentKeyCredential), { onExcessProperty: "error" });

/** Only a bare origin can receive the key. Avoid URL's normalization of alternate spellings of loopback. */
function deploymentOrigin(url: string): Option.Option<string> {
  if (!URL.canParse(url)) return Option.none();
  const bare = url.replace(/\/$/, "");
  // Preserve an explicit loopback port, including :80, which URL.origin drops.
  if (/^http:\/\/127\.0\.0\.1:\d+$/.test(bare)) return Option.some(bare);
  const { origin, protocol } = new URL(url);
  return protocol === "https:" && (bare === origin || bare === origin + ":443") ? Option.some(origin) : Option.none();
}

export const deploymentKeyParts = (key: string) =>
  Option.flatMap(Option.fromNullOr(/^(prod|dev|preview|custom):([^:|]+)\|.+$/.exec(key)), (parts) =>
    Option.all({ environment: Option.fromUndefinedOr(parts[1]), name: Option.fromUndefinedOr(parts[2]) }),
  );

function validDeployment(credential: DeploymentKeyCredential): boolean {
  const { deployKey, serverUrl, deploymentName, serverName } = credential;
  if (Option.isNone(deploymentOrigin(serverUrl)) || /\s/.test(deployKey)) return false;
  if (!Option.exists(backendHost.resourceTypes.server.id.parseId(serverName), (parsed) => parsed.id === serverName)) return false;
  if (serverUrl.includes(deployKey) || deploymentName.includes(deployKey) || serverName.includes(deployKey)) return false;
  const maybeCloudName = deploymentNameOf(new URL(serverUrl).origin);
  // The deployment API also accepts broader credentials. A cloud key must identify this exact deployment.
  if (Option.exists(maybeCloudName, (name) => name !== deploymentName || credential.hosting !== "managed")) return false;
  const maybeKey = deploymentKeyParts(deployKey);
  if (Option.isSome(maybeKey)) return credential.hosting === "managed" && maybeKey.value.name === deploymentName;
  // Self-hosted Convex generates instance|admin-key. An unqualified access token can cover a whole team.
  return credential.hosting === "selfHosted" && /^[^:|]+\|[^|]+$/.test(deployKey);
}

/** Only raw sign-in inputs inherit the organization name. Stored credentials always carry the explicit server identity. */
export function deploymentKeyOf(input: { readonly blob: string; readonly organization: string }): Option.Option<DeploymentKeyCredential> {
  const maybeInputs = decodeInputs(input.blob);
  if (Option.isNone(maybeInputs)) return Option.filter(decodeDeployment(input.blob), validDeployment);
  const maybeOrigin = deploymentOrigin(maybeInputs.value["server-url"]);
  if (Option.isNone(maybeOrigin)) return Option.none();
  const serverUrl = maybeOrigin.value;
  const deployKey = maybeInputs.value["deploy-key"];
  const maybeName = Option.orElse(deploymentNameOf(serverUrl), () => Option.map(deploymentKeyParts(deployKey), ({ name }) => name));
  return Option.filter(
    Option.some<DeploymentKeyCredential>({
      kind: CONVEX_DEPLOYMENT_KEY_OPTION_ID,
      deployKey,
      serverName: input.organization,
      deploymentName: Option.getOrElse(maybeName, () => new URL(serverUrl).host),
      serverUrl,
      hosting: Option.isSome(maybeName) ? "managed" : "selfHosted",
    }),
    validDeployment,
  );
}

const StoredCredential = Schema.Struct({
  teamToken: Schema.NonEmptyString,
  team: Schema.Number,
  serverName: Schema.NonEmptyString,
  maybeServerUrl: Schema.OptionFromNullOr(Schema.String),
  ownProject: Schema.NonEmptyString,
  // A credential stored before 0.2.0 has none: its token was the installing app's or an OAuth app's, and isn't ended.
  endable: Schema.OptionFromOptionalKey(Schema.Boolean),
}).pipe(Schema.encodeKeys({ maybeServerUrl: "serverUrl" }));

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(StoredCredential));

/** The credential a blob holds, or none. It says nothing more: a schema's error would quote the blob. */
export function credentialOfBlob(blob: string): Option.Option<ConvexCredential> {
  const maybeDeployment = decodeDeployment(blob);
  if (Option.isSome(maybeDeployment)) return Option.filter(maybeDeployment, validDeployment);
  return Option.map(decode(blob), ({ endable, ...rest }) => ({ ...rest, endable: Option.contains(endable, true) }));
}

const encodeServerUrl = Schema.encodeSync(Schema.Struct({ serverUrl: Schema.OptionFromNullOr(Schema.String) }));

export function blobOfCredential(credential: ConvexCredential): string {
  if (isDeploymentKey(credential)) return JSON.stringify(credential);
  const { maybeServerUrl, ...rest } = credential;
  return JSON.stringify({ ...rest, ...encodeServerUrl({ serverUrl: maybeServerUrl }) });
}
