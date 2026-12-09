import { Option, Schema } from "effect";

/**
 * What a managed organization's connection seals: Jive's team access token, and the one server it may be used for. The
 * app that installs this component writes it from its own records, never from a caller. So a token opened from one
 * organization's connection can't be turned on another's project, or on the installing app's own.
 */
export interface ManagedCredential {
  readonly teamToken: string;
  readonly team: number;
  /** The organization's server, whose name is its project's slug. */
  readonly serverName: string;
  /** The address recorded for that server; none until it exists. */
  readonly maybeServerUrl: Option.Option<string>;
  /** The installing app's own project in that team, which no organization's server is ever in. */
  readonly ownProject: string;
}

const StoredCredential = Schema.Struct({
  teamToken: Schema.NonEmptyString,
  team: Schema.Number,
  serverName: Schema.NonEmptyString,
  serverUrl: Schema.NullOr(Schema.String),
  ownProject: Schema.NonEmptyString,
});

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(StoredCredential));

/** The credential a blob holds, or none. It says nothing more: a schema's error would quote the blob. */
export function credentialOfBlob(blob: string): Option.Option<ManagedCredential> {
  return Option.map(decode(blob), ({ serverUrl, ...rest }) => ({ ...rest, maybeServerUrl: Option.fromNullOr(serverUrl) }));
}

export function blobOfCredential({ maybeServerUrl, ...rest }: ManagedCredential): string {
  return JSON.stringify({ ...rest, serverUrl: Option.getOrNull(maybeServerUrl) });
}
