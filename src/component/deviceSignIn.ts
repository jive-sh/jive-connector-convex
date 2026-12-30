import { Effect, Option, Result } from "effect";
import { defineDeviceSignIn, DeviceVerification, type DeviceSignInAttempt } from "jive-abstract-connector";
import { CONVEX_ACCOUNT_OPTION_ID, convexIdentity } from "../identity";
import { CONVEX_AUTH_URL } from "../oauth-app";
import { api } from "./_generated/api";
import { env } from "./_generated/server";
import { connector, startConvexDevice } from "./connector";
import { JIVE_SERVER_PROJECT, REFUSALS, blobOfDeviceSignIn } from "./signIn";

/** RFC 8628 section 3.5: a `slow_down` answer adds five seconds to the interval. */
const SLOW_DOWN_MS = 5_000;
/** The refusals a not-yet-approved device code answers, as `connection.connect` words them. */
const connectingFailed = (reason: string): string => `connecting failed: ${reason}`;

/**
 * The Convex CLI's device sign-in, which an organization's server runs through this component with
 * jive-abstract-connector's shared device sign-in. `begin` asks Convex for a code; `approve` exchanges the sealed device
 * code through the guarded `connection.connect`, so every token first exists inside the component.
 *
 * The connection serves the organization that started the sign-in, which the installing app authorized in `uses`, and
 * the one server its name names: a server's id is its organization's name (jive-resource-provider-backend-host).
 * That server is the deployment this component runs on, at the address Convex gives every function in
 * `CONVEX_CLOUD_URL`, so no person is asked for it. Whatever reach `uses` gives, the connection reaches exactly that one.
 */
export const { start, poll, present, reserve, cancelStart, activate, claim, finishPoll } = defineDeviceSignIn({
  system: convexIdentity.system,
  name: convexIdentity.name,
  maybeSealingKey: () => Option.fromUndefinedOr(env.CONNECTION_KEY),
  methods: {
    [CONVEX_ACCOUNT_OPTION_ID]: {
      // Convex's sign-in server: the factory refuses a page on any other origin.
      verification: DeviceVerification.Page({ url: CONVEX_AUTH_URL }),
      begin: async ({ requested }) => {
        const asked = connector.request(requested, Option.some(CONVEX_ACCOUNT_OPTION_ID));
        if (asked.status === "refused") return asked;
        const started = await Effect.runPromise(Effect.result(startConvexDevice()));
        return Result.isFailure(started) ? { status: "failed" } : { status: "granted", grant: started.success };
      },
      approve: async (ctx, { organization, deviceCode, requested, method }): Promise<DeviceSignInAttempt> => {
        const answer = await ctx.runAction(api.connection.connect, {
          organization,
          reach: [organization],
          method,
          requested,
          blob: blobOfDeviceSignIn({ deviceCode, serverName: organization, serverUrl: env.CONVEX_CLOUD_URL, ownProject: JIVE_SERVER_PROJECT }),
        });
        if (answer.status === "connected") {
          return {
            status: "connected",
            account: answer.account.name,
            maybeConnectionId: Option.some(answer.connection),
            maybePreviousNotEnded:
              "previousNotEnded" in answer && typeof answer.previousNotEnded === "string" ? Option.some(answer.previousNotEnded) : Option.none(),
          };
        }
        switch (answer.reason) {
          case connectingFailed(REFUSALS.pending):
            return { status: "retry", extraMs: 0 };
          case connectingFailed(REFUSALS.slowDown):
            return { status: "retry", extraMs: SLOW_DOWN_MS };
          case connectingFailed(REFUSALS.denied):
            return { status: "denied", reason: REFUSALS.denied };
          case connectingFailed(REFUSALS.expired):
            return { status: "expired" };
          default:
            return { status: "refused", reason: answer.reason };
        }
      },
    },
  },
});
