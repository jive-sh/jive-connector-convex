import { Context, Data, type Effect, type Option } from "effect";

/**
 * Convex's Management API failed or answered something else. `detail` names the status or the shape, never Convex's
 * reply or the token: a deploy job prints it in a public log. `signInExpired`: Convex no longer takes the token, HTTP 401,
 * which Convex's own CLI answers by asking for a new sign-in
 * (https://github.com/get-convex/convex-js/blob/main/src/cli/lib/utils/utils.ts). A missing permission is 403.
 */
export class ManagementRequestFailed extends Data.TaggedError("ManagementRequestFailed")<{
  readonly purpose: string;
  readonly detail: string;
  readonly signInExpired: boolean;
}> {
  override get message(): string {
    return `Convex could not ${this.purpose}: ${this.detail}`;
  }
}

/** A failure that says nothing of whether Convex still takes the token. */
export const requestFailed = (input: { readonly purpose: string; readonly detail: string }): ManagementRequestFailed =>
  new ManagementRequestFailed({ ...input, signInExpired: false });

export interface ConvexProject {
  readonly id: number;
  readonly slug: string;
}

export interface ConvexCloudDeployment {
  /** Convex's generated name, e.g. `happy-otter-123`. */
  readonly name: string;
  readonly url: string;
}

export interface ConvexTeamDeployment extends ConvexCloudDeployment {
  readonly projectId: number;
  readonly deploymentType: string;
  readonly reference: string;
}

export interface ConvexUsageMetricReading {
  readonly metric: string;
  readonly unit: string;
  readonly currentMonth: number;
}

export interface ConvexDeploymentUsage {
  readonly seedStatus: string;
  readonly metrics: ReadonlyArray<ConvexUsageMetricReading>;
}

export interface MintedDeployKey {
  readonly deployKey: string;
  readonly expiresAt: number;
}

/**
 * Convex's cloud, as a team access token reaches it, and as a device sign-in's personal access token reaches it while
 * the sign-in makes the team token (https://docs.convex.dev/management-api).
 */
export interface IManagementApi {
  /** The team a team access token belongs to; fails for any other kind of token. */
  teamOfToken(token: string): Effect.fn.Return<number, ManagementRequestFailed>;
  findProject(input: {
    readonly token: string;
    readonly team: number;
    readonly slug: string;
  }): Effect.fn.Return<Option.Option<ConvexProject>, ManagementRequestFailed>;
  /** Creates the project; fails if Convex gave it another slug, since every later call finds it by this one. */
  createProject(input: { readonly token: string; readonly team: number; readonly slug: string }): Effect.fn.Return<ConvexProject, ManagementRequestFailed>;
  /** Every cloud production deployment of the project: Convex allows several, so none of them is "the" one. */
  productionDeployments(input: {
    readonly token: string;
    readonly project: ConvexProject;
  }): Effect.fn.Return<ReadonlyArray<ConvexCloudDeployment>, ManagementRequestFailed>;
  createProductionDeployment(input: {
    readonly token: string;
    readonly project: ConvexProject;
    readonly region: string;
  }): Effect.fn.Return<ConvexCloudDeployment, ManagementRequestFailed>;
  /** A key for one deployment that Convex ends an hour after it was made. */
  createDeployKey(input: {
    readonly token: string;
    readonly deployment: ConvexCloudDeployment;
    readonly keyName: string;
  }): Effect.fn.Return<MintedDeployKey, ManagementRequestFailed>;
  /** A personal access token of the account `token` signed in, made with the device sign-in's own access token; Convex ends it at `expiresAt`. */
  createPersonalAccessToken(input: {
    readonly token: string;
    readonly name: string;
    readonly expiresAt: number;
  }): Effect.fn.Return<string, ManagementRequestFailed>;
  /** Deletes the personal access token `token`, using that token. */
  deletePersonalAccessToken(input: { readonly token: string }): Effect.fn.Return<void, ManagementRequestFailed>;
  /** The team whose project holds the cloud deployment named `deployment`, or none when `token` can't see that deployment. */
  teamOfDeployment(input: { readonly token: string; readonly deployment: string }): Effect.fn.Return<Option.Option<number>, ManagementRequestFailed>;
  /** A team access token for `team` with no expiry, made with `token`, a personal access token of one of its members. */
  createTeamAccessToken(input: { readonly token: string; readonly team: number; readonly name: string }): Effect.fn.Return<string, ManagementRequestFailed>;
  /** Deletes the team access token `token`, using that token. One Convex no longer takes is already ended. */
  deleteTeamAccessToken(input: { readonly token: string; readonly team: number }): Effect.fn.Return<void, ManagementRequestFailed>;
  /** Lists every project in `team` via cursor pagination. */
  listTeamProjects(input: { readonly token: string; readonly team: number }): Effect.fn.Return<ReadonlyArray<ConvexProject>, ManagementRequestFailed>;
  /** Lists every cloud deployment in `team` via cursor pagination. */
  listTeamDeployments(input: { readonly token: string; readonly team: number }): Effect.fn.Return<ReadonlyArray<ConvexTeamDeployment>, ManagementRequestFailed>;
  /** Verify access without returning any environment values to the caller. */
  verifyDeploymentKey(input: { readonly deployKey: string; readonly serverUrl: string }): Effect.fn.Return<boolean, ManagementRequestFailed>;
  /** Reads current-month usage from one Convex deployment's `/api/v1/get_current_usage` endpoint. */
  readDeploymentUsage(input: { readonly token: string; readonly deploymentUrl: string }): Effect.fn.Return<ConvexDeploymentUsage, ManagementRequestFailed>;
}
export class ManagementApi extends Context.Service<ManagementApi, IManagementApi>()("ManagementApi") {}
