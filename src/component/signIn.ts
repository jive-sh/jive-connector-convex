import { Array as Arr, Clock, Data, Effect, Exit, Option, Result, Schema, pipe } from "effect";
import { ManagementApi } from "./managementApi/interface";
import { OAuthServer, type SignInServerFailed } from "./oauthServer/interface";

/** How long the sign-in's personal access token lives at most: Convex's shortest lifetime, 30 minutes, and five more. */
const PERSONAL_TOKEN_LIFETIME_MINUTES = 35;

/**
 * Why connecting may be refused, in words that hold nothing of anyone's: jive-abstract-connector's `connect` returns
 * these, never a failure's own message. The first four are RFC 8628's answers while the person hasn't approved yet,
 * which the device sign-in polls on.
 */
export const REFUSALS = {
  pending: "Convex is waiting for the person to approve the sign-in",
  slowDown: "Convex asked for a longer polling interval",
  denied: "the sign-in was declined on Convex's page",
  expired: "the Convex sign-in code expired",
  invalidDeployment: "Use a deploy key or self-hosted admin key for this deployment. Enter the HTTPS origin or http://127.0.0.1 with a port.",
  deploymentKeyRefused: "Convex rejected the key. Check that it belongs to this deployment and can list environment variables.",
  deploymentUnavailable: "Jive could not verify the key. Check the deployment URL and try again.",
  wrongMethod: "Choose the sign-in method that matches this Convex credential.",
  signInRefused: "Convex refused the sign-in",
  convexUnusable: "Convex couldn't be reached, or answered something its API doesn't describe",
  ownProject: "Jive's own server's project is no organization's",
  notACloudServer: "this organization's server isn't a deployment in Convex's cloud",
  serverUnseen: "the Convex account that signed in can't see this organization's server",
  noTeamToken: "Convex didn't make a team access token for the team that holds this organization's server",
  personalTokenKept: `Convex didn't delete the personal access token the sign-in made, so the sign-in was ended; Convex ends that token ${PERSONAL_TOKEN_LIFETIME_MINUTES} minutes after it was made`,
  notTheServersTeam: "the Convex team that holds this organization's server doesn't hold it as the production deployment of the organization's project",
} as const satisfies Readonly<Record<string, string>>;

/** A device sign-in refused, for one of `REFUSALS`. */
export class SignInRefused extends Data.TaggedError("SignInRefused")<{ readonly code: keyof typeof REFUSALS }> {}

const refused = (code: keyof typeof REFUSALS) => new SignInRefused({ code });

/** Convex's sign-in server's answers, as this connector's refusals. */
const SIGN_IN_SERVER_REFUSALS: Readonly<Record<SignInServerFailed["code"], keyof typeof REFUSALS>> = {
  pending: "pending",
  slowDown: "slowDown",
  denied: "denied",
  expired: "expired",
  refused: "signInRefused",
  unusable: "convexUnusable",
};

/** Convex's sign-in server's failure, as this connector's refusal. */
export const refusedBySignInServer = ({ code }: SignInServerFailed): SignInRefused => refused(SIGN_IN_SERVER_REFUSALS[code]);

/**
 * The project of Jive's own server in the Convex team that holds the servers Jive manages for organizations, which no
 * organization's server is ever in. Jive's server names it so, and sent it as `ownProject` with each Convex sign-in
 * before 0.2.0.
 * https://github.com/jive-sh/server/blob/9f00af5ac6732f8e926bd71e15d65720dbf6296b/convex/model/convexServers.ts#L60-L61
 * https://github.com/jive-sh/server/blob/9f00af5ac6732f8e926bd71e15d65720dbf6296b/convex/connectorSignIns.ts#L206
 */
export const JIVE_SERVER_PROJECT = "jive-server";

/**
 * What the device sign-in brings `connection.connect`: the device code, and the organization's server, which the
 * component names from the deployment it runs on (`deviceSignIn.ts`).
 */
const DeviceSignIn = Schema.fromJsonString(
  Schema.Struct({
    deviceCode: Schema.NonEmptyString,
    serverName: Schema.NonEmptyString,
    serverUrl: Schema.NonEmptyString,
    ownProject: Schema.NonEmptyString,
  }),
);
export type DeviceSignIn = typeof DeviceSignIn.Type;

export const deviceSignInOfBlob = Schema.decodeUnknownOption(DeviceSignIn);

export const blobOfDeviceSignIn = (signIn: DeviceSignIn): string => JSON.stringify(signIn);

/**
 * The name of the Convex cloud deployment at `url`, or none for any other address. Convex's spec gives a deployment's
 * address as its name under `convex.cloud`, with its region between them outside the first region (`deploymentUrl`'s
 * examples "https://joyful-capybara-123.convex.cloud" and "https://calm-cow-456.eu-west-1.convex.cloud", and `name`'s
 * "playful-otter-123", in https://api.convex.dev/v1/openapi.json).
 */
export function deploymentNameOf(url: string): Option.Option<string> {
  if (!URL.canParse(url)) return Option.none();
  const parsed = new URL(url);
  const labels = parsed.hostname.split(".");
  // Only an origin: no path, query, port or credentials.
  const isCloudAddress =
    parsed.protocol === "https:" && parsed.origin === url && (labels.length === 3 || labels.length === 4) && parsed.hostname.endsWith(".convex.cloud");
  return isCloudAddress ? Option.filter(Arr.head(labels), (name) => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) : Option.none();
}

/**
 * A team access token for the team that holds the deployment `deployment`, made the way the Convex CLI signs in: the
 * device's access token, once the person has approved, is spent on a personal access token. That token finds the
 * deployment's team and makes the team token, and is deleted on every path, a failure or a timeout included: it
 * reaches every team the account is in, so it is never kept. A team token made while the personal token can't be
 * deleted is deleted too, and the sign-in refused.
 */
export function* teamTokenFor(input: {
  readonly deviceCode: string;
  readonly deployment: string;
  readonly serverName: string;
}): Effect.fn.Return<{ readonly team: number; readonly teamToken: string }, SignInRefused, ManagementApi | OAuthServer> {
  const oauth = yield* OAuthServer;
  const api = yield* ManagementApi;
  const deviceToken = yield* pipe(
    Effect.gen(() => oauth.deviceAccessToken(input.deviceCode)),
    Effect.mapError(refusedBySignInServer),
  );
  const expiresAt = (yield* Clock.currentTimeMillis) + PERSONAL_TOKEN_LIFETIME_MINUTES * 60 * 1000;
  return yield* Effect.acquireUseRelease(
    pipe(
      Effect.gen(() => api.createPersonalAccessToken({ token: deviceToken, name: `jive-sign-in-${crypto.randomUUID()}`, expiresAt })),
      Effect.mapError(() => refused("signInRefused")),
    ),
    (personal) =>
      Effect.gen(function* () {
        const maybeTeam = yield* pipe(
          Effect.gen(() => api.teamOfDeployment({ token: personal, deployment: input.deployment })),
          Effect.mapError(() => refused("convexUnusable")),
        );
        if (Option.isNone(maybeTeam)) return yield* Effect.fail(refused("serverUnseen"));
        const name = `jive-${input.serverName}-${crypto.randomUUID()}`;
        const teamToken = yield* pipe(
          Effect.gen(() => api.createTeamAccessToken({ token: personal, team: maybeTeam.value, name })),
          Effect.mapError(() => refused("noTeamToken")),
        );
        return { team: maybeTeam.value, teamToken };
      }),
    (personal, exit) =>
      Effect.gen(function* () {
        const deleted = yield* Effect.result(Effect.gen(() => api.deletePersonalAccessToken({ token: personal })));
        if (Result.isSuccess(deleted)) return;
        if (Exit.isSuccess(exit)) yield* Effect.ignore(Effect.gen(() => api.deleteTeamAccessToken({ token: exit.value.teamToken, team: exit.value.team })));
        return yield* Effect.fail(refused("personalTokenKept"));
      }),
  );
}
