import { v, type Infer } from "convex/values";
import { Clock, Effect, Option, Result, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { openCredential } from "jive-abstract-connector";
import { convexIdentity } from "../identity";
import { internal } from "./_generated/api";
import { action, env } from "./_generated/server";
import { configuredManagementApiUrl } from "./connector";
import { credentialOfBlob } from "./managedCredential";
import { ManagementApi } from "./managementApi/interface";
import { managementApiLayer } from "./managementApi/impl";

const usageMetricValidator = v.object({
  metric: v.string(),
  unit: v.string(),
  currentMonth: v.number(),
});

const deploymentUsageResultValidator = v.union(
  v.object({
    status: v.literal("measured"),
    seedStatus: v.string(),
    metrics: v.array(usageMetricValidator),
  }),
  v.object({
    status: v.literal("unavailable"),
    reason: v.string(),
  }),
);

const deploymentSnapshotValidator = v.object({
  deployment: v.string(),
  project: v.string(),
  organization: v.string(),
  environment: v.string(),
  deploymentUrl: v.string(),
  usage: deploymentUsageResultValidator,
});

const teamUsageAnswerValidator = v.union(
  v.object({
    status: v.literal("measured"),
    team: v.number(),
    sampledAt: v.number(),
    deployments: v.array(deploymentSnapshotValidator),
  }),
  v.object({
    status: v.literal("refused"),
    reason: v.string(),
  }),
);
type TeamUsageAnswer = Infer<typeof teamUsageAnswerValidator>;

const scrub = (text: string, secret: string): string => (secret === "" ? text : text.replaceAll(secret, "[redacted]"));

/**
 * Reads current-month Convex usage for every cloud deployment in the connected Convex team.
 *
 * The Convex team access token stays sealed inside this component: callers receive only the
 * measured per-deployment usage readings and metadata (`deployment`, `project`, `organization`,
 * `environment`). A failing deployment yields `usage: { status: "unavailable" }` so one unreachable
 * deployment never blocks telemetry for the rest of the team.
 */
export const teamUsage = action({
  args: {
    connection: v.string(),
    organization: v.string(),
  },
  returns: teamUsageAnswerValidator,
  handler: async (ctx, args): Promise<TeamUsageAnswer> => {
    const maybeSealed = Option.fromNullOr(
      await ctx.runQuery(internal.connection.sealedOf, {
        connection: args.connection,
        organization: args.organization,
      }),
    );
    if (Option.isNone(maybeSealed)) {
      return { status: "refused" as const, reason: "that connection does not exist for this organization" };
    }
    const binding = JSON.stringify([maybeSealed.value.organization, convexIdentity.system]);
    const opened = await openCredential(Option.fromUndefinedOr(env.CONNECTION_KEY), maybeSealed.value, binding);
    if (typeof opened === "string") {
      return { status: "refused" as const, reason: `the Convex connection credential could not be opened (${opened})` };
    }
    const maybeCredential = credentialOfBlob(opened.plaintext);
    if (Option.isNone(maybeCredential)) {
      return { status: "refused" as const, reason: "the stored credential is not a Convex team credential" };
    }
    const credential = maybeCredential.value;

    const apiUrlResult = Result.try({
      try: () => configuredManagementApiUrl(),
      catch: () => "CONVEX_MANAGEMENT_API_URL is neither HTTPS nor on this machine",
    });
    if (Result.isFailure(apiUrlResult)) {
      return { status: "refused" as const, reason: apiUrlResult.failure };
    }

    const program = Effect.gen(function* () {
      const management = yield* ManagementApi;
      const sampledAt = yield* Clock.currentTimeMillis;
      const projects = yield* management.listTeamProjects({ token: credential.teamToken, team: credential.team });
      const deployments = yield* management.listTeamDeployments({ token: credential.teamToken, team: credential.team });
      const projectById = new Map(projects.map((project) => [project.id, project.slug]));

      const results = [];
      for (const deployment of deployments) {
        const project = Option.getOrElse(Option.fromUndefinedOr(projectById.get(deployment.projectId)), () => `project-${deployment.projectId}`);
        const organization = project === credential.ownProject ? args.organization : project;
        const reading = yield* pipe(
          Effect.gen(() => management.readDeploymentUsage({ token: credential.teamToken, deploymentUrl: deployment.url })),
          Effect.result,
        );
        const usage = Result.isSuccess(reading)
          ? {
              status: "measured" as const,
              seedStatus: reading.success.seedStatus,
              metrics: [...reading.success.metrics],
            }
          : {
              status: "unavailable" as const,
              reason: scrub(reading.failure.message, credential.teamToken),
            };
        results.push({
          deployment: deployment.name,
          project,
          organization,
          environment: deployment.deploymentType,
          deploymentUrl: deployment.url,
          usage,
        });
      }

      return {
        status: "measured" as const,
        team: credential.team,
        sampledAt,
        deployments: results,
      };
    });

    const outcome = await Effect.runPromise(
      pipe(
        program,
        Effect.provide(managementApiLayer(apiUrlResult.success)),
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.result,
      ),
    );
    if (Result.isFailure(outcome)) {
      if (outcome.failure.signInExpired) {
        await ctx.runMutation(internal.connection.expireSignIn, {
          connection: args.connection,
          was: maybeSealed.value.sealed,
        });
        return { status: "refused" as const, reason: "Convex no longer accepts this sign-in; sign in again." };
      }
      return { status: "refused" as const, reason: scrub(outcome.failure.message, credential.teamToken) };
    }
    return outcome.success;
  },
});
