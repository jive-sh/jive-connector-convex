import { Array as Arr, Option } from "effect";
import { CONVEX_DEPLOYMENT_KEY_OPTION_ID, convexIdentity } from "./identity";
import type { ConvexCredential } from "./component/managedCredential";

/** Convex Management API upstream hostname (`https://api.convex.dev/v1`). */
export const CONVEX_MANAGEMENT_API_HOST = "api.convex.dev";

/** Convex OAuth / OpenID Connect device authorization upstream hostname (`https://auth.convex.dev`). */
export const CONVEX_AUTH_HOST = "auth.convex.dev";

/** Cloudflare Workers runtime compatibility date targeted by the Convex Dynamic Worker bundle. */
export const CONVEX_WORKER_COMPATIBILITY_DATE = "2026-04-01";

/**
 * Static upstream egress allowlist for the Convex Dynamic Worker (`globalOutbound`).
 *
 * Every entry is either a strict lowercase public DNS hostname or a single-level `*.example.com` wildcard:
 * - `api.convex.dev`: Convex Management API (`https://api.convex.dev/v1`).
 * - `auth.convex.dev`: Convex OAuth / OpenID Connect discovery and RFC 8628 device authorization (`https://auth.convex.dev`).
 * - `*.convex.cloud`: default-region (`aws-us-east-1`) Convex Cloud deployments (`/api/v1/list_environment_variables`, `/api/v1/get_current_usage`).
 * - `*.eu-west-1.convex.cloud`, `*.ca-central-1.convex.cloud`, `*.ap-southeast-2.convex.cloud`: single-level wildcards for
 *   Convex Cloud's regional deployment hosts, because `globalOutbound` permits single-level wildcards only.
 *
 * `dashboard.convex.dev` is intentionally omitted: it is only a browser UI host (`signInHost` / `personNeeded.url`),
 * never fetched by the connector. Self-hosted `deployment-key` origins (and custom-domain or future regional
 * `deployment-key` hosts) are authorized per connection via `allowDynamicConnectionHost: true` and
 * {@link verifiedConnectionHostOf}.
 */
export const CONVEX_ALLOWED_HOSTS = [
  CONVEX_MANAGEMENT_API_HOST,
  CONVEX_AUTH_HOST,
  "*.convex.cloud",
  "*.eu-west-1.convex.cloud",
  "*.ca-central-1.convex.cloud",
  "*.ap-southeast-2.convex.cloud",
] as const;

/**
 * Zero-binding Cloudflare Dynamic Worker bundle manifest matching `jive-abstract-connector`'s
 * `WorkerBundleManifestSchema` (`jive.connector.worker`).
 */
export interface ConvexWorkerManifest {
  readonly connector: "convex";
  readonly mainModule: "dist/worker.mjs";
  readonly compatibilityDate: string;
  readonly allowedHosts: ReadonlyArray<string>;
  readonly allowDynamicConnectionHost: true;
}

/** Declarative Cloudflare Dynamic Worker manifest for `jive-connector-convex`. */
export const CONVEX_WORKER_MANIFEST = {
  connector: convexIdentity.system,
  mainModule: "dist/worker.mjs",
  compatibilityDate: CONVEX_WORKER_COMPATIBILITY_DATE,
  allowedHosts: CONVEX_ALLOWED_HOSTS,
  allowDynamicConnectionHost: true,
} as const satisfies ConvexWorkerManifest;

const MAX_HOSTNAME_LENGTH = 253;
const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_TLD_PATTERN = /^(?:[a-z]{2,}|xn--[a-z0-9-]{1,59}[a-z0-9])$/;
const NUMERIC_LABEL_PATTERN = /^[0-9]+$/;
const HEX_NUMERIC_LABEL_PATTERN = /^0x[0-9a-f]+$/;
const CONTROL_OR_WHITESPACE_PATTERN = /[\s\p{Cc}]/u;

const FORBIDDEN_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa", ".localdomain", ".invalid", ".intranet", ".lan", ".corp", ".arpa"] as const;

function hasForbiddenHostSuffix(hostname: string): boolean {
  return FORBIDDEN_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

function rawAuthorityHasUserinfo(rawUrl: string): boolean {
  const schemeSeparatorIndex = rawUrl.indexOf("://");
  if (schemeSeparatorIndex < 0) return false;
  const afterScheme = rawUrl.slice(schemeSeparatorIndex + 3);
  let authorityEnd = afterScheme.length;
  for (let index = 0; index < afterScheme.length; index += 1) {
    const ch = afterScheme.charAt(index);
    if (ch === "/" || ch === "?" || ch === "#" || ch === "\\") {
      authorityEnd = index;
      break;
    }
  }
  return afterScheme.slice(0, authorityEnd).includes("@");
}

/**
 * Whether `hostname` is a strict lowercase public DNS hostname eligible for `globalOutbound` allowlisting.
 * Rejects wildcards, schemes, paths, ports, userinfo, IPv4/IPv6/numeric/hex literals, single-label hosts, `localhost`,
 * private/link-local/internal suffixes, uppercase, whitespace/control characters, and invalid DNS labels.
 */
export function isSafePublicHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) return false;
  if (hostname !== hostname.trim() || hostname !== hostname.toLowerCase()) return false;
  if (CONTROL_OR_WHITESPACE_PATTERN.test(hostname)) return false;
  if (hostname.includes(":") || hostname.includes("[") || hostname.includes("]")) return false;
  if (hostname === "localhost" || hasForbiddenHostSuffix(hostname)) return false;
  const labels = hostname.split(".");
  if (labels.length < 2) return false;
  let allNumericLike = true;
  for (const label of labels) {
    if (!HOST_LABEL_PATTERN.test(label)) return false;
    if (!NUMERIC_LABEL_PATTERN.test(label) && !HEX_NUMERIC_LABEL_PATTERN.test(label)) {
      allNumericLike = false;
    }
  }
  if (allNumericLike) return false;
  const maybeTld = Arr.last(labels);
  if (Option.isNone(maybeTld) || !HOST_TLD_PATTERN.test(maybeTld.value)) return false;
  if (!URL.canParse(`https://${hostname}`)) return false;
  const parsed = new URL(`https://${hostname}`);
  return parsed.hostname === hostname && parsed.host === hostname;
}

/**
 * Whether `pattern` is a valid `allowedHosts` entry under the Dynamic Workers contract: either a strict lowercase
 * public DNS hostname (`api.convex.dev`) or a single-level wildcard (`*.convex.cloud`, `*.eu-west-1.convex.cloud`).
 * Rejects bare `*`, `*.tld`, multi-level or inline wildcards (`*.*.convex.cloud`, `a.*.convex.cloud`), IPs,
 * `localhost`, private suffixes, schemes, paths, ports, uppercase, and whitespace/control characters.
 */
export function isValidAllowedHost(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_HOSTNAME_LENGTH) return false;
  if (pattern.startsWith("*.")) {
    return isSafePublicHostname(pattern.slice(2));
  }
  return isSafePublicHostname(pattern);
}

/**
 * Whether a concrete lowercase public `hostname` matches a validated `allowedHosts` `pattern` (exact match or
 * single-level `*.example.com` wildcard matching exactly one DNS label).
 */
export function matchesAllowedHost(pattern: string, hostname: string): boolean {
  if (!isValidAllowedHost(pattern) || !isSafePublicHostname(hostname)) return false;
  if (!pattern.startsWith("*.")) return pattern === hostname;
  const suffix = pattern.slice(1);
  if (!hostname.endsWith(suffix)) return false;
  const prefix = hostname.slice(0, hostname.length - suffix.length);
  return prefix.length > 0 && !prefix.includes(".");
}

/**
 * Whether `hostname` is allowed for an outbound HTTPS request from the Convex Dynamic Worker, considering both the
 * static {@link CONVEX_ALLOWED_HOSTS} list and an optional exact-match `maybeVerifiedConnectionHost`.
 */
export function isHostAllowedForConvexWorker(hostname: string, maybeVerifiedConnectionHost: Option.Option<string> = Option.none()): boolean {
  if (!isSafePublicHostname(hostname)) return false;
  if (CONVEX_WORKER_MANIFEST.allowedHosts.some((pattern) => matchesAllowedHost(pattern, hostname))) return true;
  return (
    CONVEX_WORKER_MANIFEST.allowDynamicConnectionHost &&
    Option.exists(maybeVerifiedConnectionHost, (verifiedHost) => isSafePublicHostname(verifiedHost) && verifiedHost === hostname)
  );
}

/**
 * Extracts and validates the public lowercase DNS hostname from a bare HTTPS origin URL (accepting an optional single
 * trailing slash or explicit `:443`, and rejecting HTTP, non-default ports, embedded userinfo, paths, queries,
 * fragments, IP literals, loopback, private suffixes, whitespace, and control characters).
 */
export function publicHttpsOriginHostOf(rawUrl: string): Option.Option<string> {
  if (rawUrl.length === 0 || rawUrl.trim() !== rawUrl || CONTROL_OR_WHITESPACE_PATTERN.test(rawUrl)) return Option.none();
  if (rawAuthorityHasUserinfo(rawUrl) || !URL.canParse(rawUrl)) return Option.none();
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.port !== "") return Option.none();
  const bare = rawUrl.endsWith("/") ? rawUrl.slice(0, -1) : rawUrl;
  const normalizedBare = bare.toLowerCase();
  if (normalizedBare !== parsed.origin && normalizedBare !== `${parsed.origin}:443`) return Option.none();
  return isSafePublicHostname(parsed.hostname) ? Option.some(parsed.hostname) : Option.none();
}

/**
 * Extracts and validates the per-connection dynamic upstream hostname from a `deployment-key` credential for the
 * Gateway's `globalOutbound` allowlist (`maybeVerifiedConnectionHost`).
 *
 * Returns `Option.some(hostname)` only for `deployment-key` credentials whose `serverUrl` is a strict bare public HTTPS
 * origin (covering self-hosted Convex servers, custom-domain managed deployments, and regional cloud deployments).
 * Returns `Option.none()` for `convex-account` (`ManagedCredential`) credentials and for any non-public, loopback, or
 * malformed deployment URL.
 */
export function verifiedConnectionHostOf(credential: ConvexCredential): Option.Option<string> {
  if (!("kind" in credential) || credential.kind !== CONVEX_DEPLOYMENT_KEY_OPTION_ID) return Option.none();
  return publicHttpsOriginHostOf(credential.serverUrl);
}

/**
 * Resolves and validates a Convex Management API or Auth service URL without reading `process.env`.
 * Defaults to `defaultUrl` when `maybeConfiguredUrl` is `Option.none()`. Accepts HTTPS URLs or loopback
 * `http://127.0.0.1:<port>` URLs for local tests, rejecting embedded credentials, queries, fragments, whitespace, and
 * control characters.
 */
export function convexServiceUrlOf(maybeConfiguredUrl: Option.Option<string>, defaultUrl: string): Option.Option<string> {
  const raw = Option.getOrElse(maybeConfiguredUrl, () => defaultUrl);
  if (raw.length === 0 || raw.trim() !== raw || CONTROL_OR_WHITESPACE_PATTERN.test(raw)) return Option.none();
  if (rawAuthorityHasUserinfo(raw) || !URL.canParse(raw)) return Option.none();
  const parsed = new URL(raw);
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return Option.none();
  const isLoopback = parsed.protocol === "http:" && /^http:\/\/127\.0\.0\.1:\d+(\/|$)/.test(raw);
  if (parsed.protocol !== "https:" && !isLoopback) return Option.none();
  return Option.some(raw);
}
