import { Clock, Effect, Layer, Option, Schema, pipe } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { DEVICE_GRANT, DEVICE_SCOPE, DISCOVERY_PATH, OAUTH_CLIENT_ID } from "../../oauth-app";
import { OAuthServer, SignInServerFailed, type IOAuthServer } from "./interface";

/** The endpoints a device sign-in uses: OpenID Connect Discovery 1.0 section 3, and RFC 8628 section 4. */
const Discovery = Schema.fromJsonString(Schema.Struct({
  issuer: Schema.String,
  device_authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
}));

/** RFC 8628 section 3.2. */
const DeviceAuthorizationAnswer = Schema.fromJsonString(Schema.Struct({
  device_code: Schema.String,
  user_code: Schema.String,
  verification_uri: Schema.String,
  verification_uri_complete: Schema.optionalKey(Schema.String),
  expires_in: Schema.Number,
  interval: Schema.optionalKey(Schema.Number),
}));

/** RFC 6749 sections 5.1 and 5.2, which RFC 8628 section 3.5 answers with: a pending sign-in is an `error` with HTTP 400. */
const TokenAnswer = Schema.fromJsonString(Schema.Struct({
  access_token: Schema.optionalKey(Schema.String),
  token_type: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
}));

/** RFC 8628 section 3.5's errors while the person hasn't finished. */
const DEVICE_ERRORS: ReadonlyMap<string, "pending" | "slowDown" | "denied" | "expired"> = new Map([
  ["authorization_pending", "pending"],
  ["slow_down", "slowDown"],
  ["access_denied", "denied"],
  ["expired_token", "expired"],
]);

/** RFC 8628 section 3.2: five seconds when the server names no interval. */
const DEVICE_INTERVAL_SECONDS = 5;
const LONGEST_INTERVAL_SECONDS = 900;
const LONGEST_DEVICE_SECONDS = 1800;
const DEVICE_CODE = /^[\x21-\x7e]{1,1024}$/;
const USER_CODE = /^[A-Za-z0-9-]{1,32}$/;
const TIMEOUT = "20 seconds";

interface Answer {
  readonly status: number;
  readonly text: string;
}

const failed = (code: SignInServerFailed["code"], detail: string) => new SignInServerFailed({ code, detail });

class OAuthServerImpl implements IOAuthServer {
  /** `address` is the issuer: Convex's sign-in server, or a test's fake on this machine. */
  constructor(private readonly address: string, private readonly client: HttpClient.HttpClient) {}

  /** One request. A failure names the call, never the request: a form holds the device code. */
  private *exchange(input: { readonly request: HttpClientRequest.HttpClientRequest; readonly doing: string }): Effect.fn.Return<Answer, SignInServerFailed> {
    const client = this.client;
    return yield* pipe(
      Effect.gen(function* () {
        const response = yield* client.execute(pipe(input.request, HttpClientRequest.setHeaders({ accept: "application/json" })));
        return { status: response.status, text: yield* response.text };
      }),
      Effect.timeout(TIMEOUT),
      Effect.mapError(() => failed("unusable", `${input.doing}: Convex's sign-in server didn't answer`)),
    );
  }

  private *postForm(input: { readonly url: string; readonly form: Readonly<Record<string, string>>; readonly doing: string }): Effect.fn.Return<Answer, SignInServerFailed> {
    const request = pipe(HttpClientRequest.post(input.url), HttpClientRequest.bodyUrlParams({ client_id: OAUTH_CLIENT_ID, ...input.form }));
    return yield* this.exchange({ request, doing: input.doing });
  }

  /**
   * The device and token endpoints the issuer's discovery document names. The issuer it names must be this one (OpenID
   * Connect Discovery 1.0 section 4.3), and both endpoints must be on its origin, so a device code or token goes nowhere
   * else.
   */
  private *endpoints(doing: string): Effect.fn.Return<{ readonly device: string; readonly token: string }, SignInServerFailed> {
    const answer = yield* this.exchange({ request: HttpClientRequest.get(`${this.address}${DISCOVERY_PATH}`), doing });
    if (answer.status !== 200) return yield* Effect.fail(failed("unusable", `${doing}: Convex's discovery document answered HTTP ${answer.status}`));
    const document = Schema.decodeUnknownOption(Discovery)(answer.text);
    if (Option.isNone(document)) return yield* Effect.fail(failed("unusable", `${doing}: Convex's discovery document names no device and token endpoints`));
    const { issuer, device_authorization_endpoint: device, token_endpoint: token } = document.value;
    const origin = new URL(this.address).origin;
    const onIssuer = (endpoint: string) => URL.canParse(endpoint) && new URL(endpoint).origin === origin;
    if (issuer !== this.address || !onIssuer(device) || !onIssuer(token)) {
      return yield* Effect.fail(failed("unusable", `${doing}: Convex's discovery document names another issuer, or an endpoint on another server`));
    }
    return { device, token };
  }

  *startDeviceAuthorization() {
    const doing = "starting a Convex sign-in";
    const { device } = yield* this.endpoints(doing);
    // Measured before the request, so the expiry is never later than Convex's.
    const startedAt = yield* Clock.currentTimeMillis;
    const answer = yield* this.postForm({ url: device, form: { scope: DEVICE_SCOPE }, doing });
    if (answer.status !== 200) return yield* Effect.fail(failed("refused", `${doing}: Convex answered HTTP ${answer.status}`));
    const decoded = Schema.decodeUnknownOption(DeviceAuthorizationAnswer)(answer.text);
    if (Option.isNone(decoded)) return yield* Effect.fail(failed("unusable", `${doing}: Convex's answer isn't a device sign-in`));
    const grant = decoded.value;
    const interval = grant.interval ?? DEVICE_INTERVAL_SECONDS;
    if (!DEVICE_CODE.test(grant.device_code) || !USER_CODE.test(grant.user_code)
      || !Number.isSafeInteger(interval) || interval < 1 || interval > LONGEST_INTERVAL_SECONDS
      || !Number.isSafeInteger(grant.expires_in) || grant.expires_in < 1 || grant.expires_in > LONGEST_DEVICE_SECONDS) {
      return yield* Effect.fail(failed("unusable", `${doing}: Convex returned a device sign-in outside RFC 8628's bounds`));
    }
    return {
      deviceCode: grant.device_code,
      userCode: grant.user_code,
      verificationUrl: grant.verification_uri,
      maybeVerificationUrlComplete: Option.fromUndefinedOr(grant.verification_uri_complete),
      expiresAt: startedAt + grant.expires_in * 1000,
      intervalMs: interval * 1000,
    };
  }

  *deviceAccessToken(deviceCode: string) {
    const doing = "polling the Convex sign-in";
    const { token } = yield* this.endpoints(doing);
    const answer = yield* this.postForm({ url: token, form: { grant_type: DEVICE_GRANT, device_code: deviceCode }, doing });
    const decoded = Schema.decodeUnknownOption(TokenAnswer)(answer.text);
    if (Option.isNone(decoded)) return yield* Effect.fail(failed("unusable", `${doing}: Convex answered HTTP ${answer.status} with no token answer`));
    const body = decoded.value;
    if (body.error !== undefined) return yield* Effect.fail(failed(DEVICE_ERRORS.get(body.error) ?? "refused", `${doing}: Convex answered ${body.error}`));
    if (answer.status !== 200) return yield* Effect.fail(failed("refused", `${doing}: Convex answered HTTP ${answer.status}`));
    if (body.access_token === undefined || body.access_token === "" || (body.token_type !== undefined && body.token_type.toLowerCase() !== "bearer")) {
      return yield* Effect.fail(failed("unusable", `${doing}: Convex's answer holds no bearer token`));
    }
    return body.access_token;
  }
}

/** Convex's sign-in server at `address`, or a test's fake. */
export const oauthServerLayer = (address: string): Layer.Layer<OAuthServer, never, HttpClient.HttpClient> =>
  Layer.effect(OAuthServer, Effect.map(HttpClient.HttpClient, (client) => new OAuthServerImpl(address, client)));
