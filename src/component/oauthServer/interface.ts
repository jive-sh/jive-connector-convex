import { Context, Data, type Effect, type Option } from "effect";

/**
 * Why Convex's sign-in server gave no token. The first four are RFC 8628 section 3.5's answers while the person hasn't
 * finished, which a device sign-in polls on; `refused` is any other refusal, and `unusable` a server that couldn't be
 * reached or answered something RFC 8628 doesn't describe. `detail` names the status or the shape, never the server's
 * reply: it can hold a code or a token.
 */
export class SignInServerFailed extends Data.TaggedError("SignInServerFailed")<{
  readonly code: "pending" | "slowDown" | "denied" | "expired" | "refused" | "unusable";
  readonly detail: string;
}> {}

/** A started device sign-in (RFC 8628 section 3.2): what the person approves on, and what the component polls with. */
export interface DeviceAuthorization {
  readonly deviceCode: string;
  readonly userCode: string;
  /** Convex's page, where the person types `userCode`. */
  readonly verificationUrl: string;
  /** The same page with the code already in it, so approving is one click. */
  readonly maybeVerificationUrlComplete: Option.Option<string>;
  readonly expiresAt: number;
  readonly intervalMs: number;
}

/**
 * Convex's sign-in server as the Convex CLI's public client reaches it: by the endpoints its OpenID discovery document
 * names, with the client's id and no secret.
 */
export interface IOAuthServer {
  /** Asks Convex for a device code, a code for the person, and the page they approve the sign-in on. */
  startDeviceAuthorization(): Effect.fn.Return<DeviceAuthorization, SignInServerFailed>;
  /** Polls the token endpoint once with `deviceCode`: the device's access token once the person has approved. */
  deviceAccessToken(deviceCode: string): Effect.fn.Return<string, SignInServerFailed>;
}
export class OAuthServer extends Context.Service<OAuthServer, IOAuthServer>()("OAuthServer") {}
