import { Option, Schema } from "effect";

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
export function credentialOfBlob(blob: string): Option.Option<ManagedCredential> {
  return Option.map(decode(blob), ({ endable, ...rest }) => ({ ...rest, endable: Option.contains(endable, true) }));
}

const encodeServerUrl = Schema.encodeSync(Schema.Struct({ serverUrl: Schema.OptionFromNullOr(Schema.String) }));

export function blobOfCredential({ maybeServerUrl, ...rest }: ManagedCredential): string {
  return JSON.stringify({ ...rest, ...encodeServerUrl({ serverUrl: maybeServerUrl }) });
}
