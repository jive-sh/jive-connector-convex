import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { CONVEX_DEPLOYMENT_KEY_OPTION_ID, convexIdentity } from "../src/identity";
import { CONVEX_AUTH_URL } from "../src/oauth-app";
import { deploymentKeyOf, type DeploymentKeyCredential, type ManagedCredential } from "../src/component/managedCredential";
import { CONVEX_MANAGEMENT_API_URL } from "../src/component/managementApi/impl";
import {
  CONVEX_ALLOWED_HOSTS,
  CONVEX_AUTH_HOST,
  CONVEX_MANAGEMENT_API_HOST,
  CONVEX_WORKER_COMPATIBILITY_DATE,
  CONVEX_WORKER_MANIFEST,
  convexServiceUrlOf,
  isHostAllowedForConvexWorker,
  isSafePublicHostname,
  isValidAllowedHost,
  matchesAllowedHost,
  publicHttpsOriginHostOf,
  verifiedConnectionHostOf,
} from "../src/worker-manifest";

const FORBIDDEN_MANIFEST_FIELDS = ["bindings", "scriptName", "entrypoint", "readinessPath", "additionalModules"] as const;

const managedCredential: ManagedCredential = {
  teamToken: "team-token-example",
  team: 4242,
  serverName: "acme",
  maybeServerUrl: Option.some("https://joyful-capybara-123.convex.cloud"),
  ownProject: "jive-server",
  endable: true,
};

const deploymentKeyCredential = (overrides: { readonly serverUrl: string; readonly hosting: "managed" | "selfHosted" }): DeploymentKeyCredential => ({
  kind: CONVEX_DEPLOYMENT_KEY_OPTION_ID,
  deployKey: overrides.hosting === "managed" ? "prod:d-acme|secret-key" : "d-acme|admin-key",
  serverName: "acme",
  deploymentName: "d-acme",
  serverUrl: overrides.serverUrl,
  hosting: overrides.hosting,
});

describe("CONVEX_WORKER_MANIFEST", () => {
  test("declares the zero-binding Dynamic Workers descriptor with exact allowedHosts and dynamic host opt-in", () => {
    expect(CONVEX_WORKER_MANIFEST).toEqual({
      connector: "convex",
      mainModule: "dist/worker.mjs",
      compatibilityDate: CONVEX_WORKER_COMPATIBILITY_DATE,
      allowedHosts: [
        "api.convex.dev",
        "auth.convex.dev",
        "*.convex.cloud",
        "*.eu-west-1.convex.cloud",
        "*.ca-central-1.convex.cloud",
        "*.ap-southeast-2.convex.cloud",
      ],
      allowDynamicConnectionHost: true,
    });
    expect(CONVEX_WORKER_MANIFEST.connector).toBe(convexIdentity.system);
    expect(CONVEX_WORKER_MANIFEST.compatibilityDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new URL(CONVEX_MANAGEMENT_API_URL).hostname).toBe(CONVEX_MANAGEMENT_API_HOST);
    expect(new URL(CONVEX_AUTH_URL).hostname).toBe(CONVEX_AUTH_HOST);

    for (const forbidden of FORBIDDEN_MANIFEST_FIELDS) {
      expect(forbidden in CONVEX_WORKER_MANIFEST).toBe(false);
    }

    expect(CONVEX_ALLOWED_HOSTS.length).toBeLessThanOrEqual(64);
    expect(new Set(CONVEX_ALLOWED_HOSTS).size).toBe(CONVEX_ALLOWED_HOSTS.length);
    for (const entry of CONVEX_ALLOWED_HOSTS) {
      expect(isValidAllowedHost(entry)).toBe(true);
    }
    // Browser-only UI host must never be granted outbound egress.
    expect(CONVEX_WORKER_MANIFEST.allowedHosts).not.toContain("dashboard.convex.dev");
    expect(isHostAllowedForConvexWorker("dashboard.convex.dev")).toBe(false);
  });

  test("src/worker-manifest.ts has zero convex/*, _generated/*, or process.env dependencies", async () => {
    const source = await Bun.file(new URL("../src/worker-manifest.ts", import.meta.url)).text();
    const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(codeOnly).not.toContain('"convex/');
    expect(codeOnly).not.toContain("'convex/");
    expect(codeOnly).not.toContain("_generated");
    expect(codeOnly).not.toContain("process.env");
  });
});

describe("host allowlist and single-level wildcard matching", () => {
  test("allows every static Convex upstream host and single-level cloud/regional deployment hosts", () => {
    for (const host of [
      "api.convex.dev",
      "auth.convex.dev",
      "joyful-capybara-123.convex.cloud",
      "d-acme.convex.cloud",
      "calm-cow-456.eu-west-1.convex.cloud",
      "bright-fox-789.ca-central-1.convex.cloud",
      "swift-koala-101.ap-southeast-2.convex.cloud",
    ]) {
      expect(isSafePublicHostname(host)).toBe(true);
      expect(isHostAllowedForConvexWorker(host)).toBe(true);
    }
  });

  test("enforces single-level wildcards strictly (no apex, no multi-level match, no convex.site)", () => {
    expect(matchesAllowedHost("*.convex.cloud", "joyful-capybara-123.convex.cloud")).toBe(true);
    expect(matchesAllowedHost("*.convex.cloud", "convex.cloud")).toBe(false);
    expect(matchesAllowedHost("*.convex.cloud", "calm-cow-456.eu-west-1.convex.cloud")).toBe(false);
    expect(matchesAllowedHost("*.eu-west-1.convex.cloud", "calm-cow-456.eu-west-1.convex.cloud")).toBe(true);
    expect(matchesAllowedHost("*.eu-west-1.convex.cloud", "eu-west-1.convex.cloud")).toBe(false);
    expect(matchesAllowedHost("*.eu-west-1.convex.cloud", "a.b.eu-west-1.convex.cloud")).toBe(false);

    for (const deniedHost of [
      "convex.cloud",
      "dashboard.convex.dev",
      "d-acme.convex.site",
      "a.b.convex.cloud",
      "a.b.eu-west-1.convex.cloud",
      "d-acme.us-west-2.convex.cloud",
      "convex.acme.example",
    ]) {
      expect(isHostAllowedForConvexWorker(deniedHost)).toBe(false);
    }
  });

  test("rejects malformed, wildcard-abusing, private, loopback, IP-literal, and non-lowercase host patterns", () => {
    const longLabel = `${"a".repeat(64)}.example.com`;
    const oversizedHost = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example.com`;
    for (const invalidPattern of [
      "",
      " ",
      "*",
      "*.com",
      "*.cloud",
      "*.*.convex.cloud",
      "a.*.convex.cloud",
      "*-foo.convex.cloud",
      "https://api.convex.dev",
      "api.convex.dev:443",
      "api.convex.dev/v1",
      "API.CONVEX.DEV",
      "api.convex.dev\r\n",
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "0x7f000001",
      "2130706433",
      "[::1]",
      "::1",
      "localhost",
      "foo.localhost",
      "*.localhost",
      "db.internal",
      "*.internal",
      "convex.local",
      "convex.lan",
      "convex.corp",
      "convex.arpa",
      "convex.home.arpa",
      "convex.localdomain",
      "convex.invalid",
      "convex.intranet",
      "singlelabel",
      ".api.convex.dev",
      "api.convex.dev.",
      "api..convex.dev",
      "-api.convex.dev",
      "api-.convex.dev",
      "api_v1.convex.dev",
      longLabel,
      oversizedHost,
    ]) {
      expect(isValidAllowedHost(invalidPattern)).toBe(false);
      expect(isSafePublicHostname(invalidPattern)).toBe(false);
    }
  });

  test("permits an exact-match verified dynamic connection host without allowing its subdomains or unsafe hosts", () => {
    const maybeVerified = Option.some("convex.acme.example");
    expect(isHostAllowedForConvexWorker("convex.acme.example", maybeVerified)).toBe(true);
    expect(isHostAllowedForConvexWorker("sub.convex.acme.example", maybeVerified)).toBe(false);
    expect(isHostAllowedForConvexWorker("other.acme.example", maybeVerified)).toBe(false);

    // Static hosts stay allowed alongside a verified dynamic host.
    expect(isHostAllowedForConvexWorker("api.convex.dev", maybeVerified)).toBe(true);

    // Unsafe verified host candidates are never honored.
    for (const unsafeHost of ["127.0.0.1", "localhost", "convex.internal", "169.254.169.254", "*.acme.example"]) {
      expect(isHostAllowedForConvexWorker(unsafeHost, Option.some(unsafeHost))).toBe(false);
    }
  });
});

describe("publicHttpsOriginHostOf and verifiedConnectionHostOf", () => {
  test("extracts normalized public HTTPS hosts from self-hosted and managed deployment-key credentials", () => {
    expect(publicHttpsOriginHostOf("https://convex.acme.example")).toEqual(Option.some("convex.acme.example"));
    expect(publicHttpsOriginHostOf("https://convex.acme.example/")).toEqual(Option.some("convex.acme.example"));
    expect(publicHttpsOriginHostOf("https://convex.acme.example:443")).toEqual(Option.some("convex.acme.example"));
    expect(publicHttpsOriginHostOf("https://convex.acme.example:443/")).toEqual(Option.some("convex.acme.example"));
    expect(publicHttpsOriginHostOf("https://Convex.Acme.Example")).toEqual(Option.some("convex.acme.example"));

    expect(verifiedConnectionHostOf(deploymentKeyCredential({ serverUrl: "https://convex.acme.example", hosting: "selfHosted" }))).toEqual(
      Option.some("convex.acme.example"),
    );
    expect(verifiedConnectionHostOf(deploymentKeyCredential({ serverUrl: "https://d-acme.convex.cloud", hosting: "managed" }))).toEqual(
      Option.some("d-acme.convex.cloud"),
    );
    expect(verifiedConnectionHostOf(deploymentKeyCredential({ serverUrl: "https://d-acme.ap-northeast-1.convex.cloud", hosting: "managed" }))).toEqual(
      Option.some("d-acme.ap-northeast-1.convex.cloud"),
    );
    expect(verifiedConnectionHostOf(deploymentKeyCredential({ serverUrl: "https://api.acme.example", hosting: "managed" }))).toEqual(
      Option.some("api.acme.example"),
    );
  });

  test("returns Option.none() for ManagedCredential (convex-account) credentials", () => {
    expect(verifiedConnectionHostOf(managedCredential)).toEqual(Option.none());
    expect(verifiedConnectionHostOf({ ...managedCredential, maybeServerUrl: Option.none() })).toEqual(Option.none());
  });

  test("rejects non-HTTPS, loopback, private, non-default port, credentialed, path/query/hash, and malformed deployment URLs", () => {
    for (const rejectedUrl of [
      "",
      "not-a-url",
      "http://convex.acme.example",
      "http://127.0.0.1:3210",
      "https://127.0.0.1",
      "https://10.0.0.1",
      "https://169.254.169.254",
      "https://[::1]",
      "https://localhost",
      "https://convex.localhost",
      "https://convex.internal",
      "https://convex.local",
      "https://convex.acme.example:8443",
      "https://user@convex.acme.example",
      "https://user:pass@convex.acme.example",
      "https://@convex.acme.example",
      "https://convex.acme.example/api",
      "https://convex.acme.example//",
      "https://convex.acme.example?a=1",
      "https://convex.acme.example?",
      "https://convex.acme.example#frag",
      "https://convex.acme.example#",
      " https://convex.acme.example",
      "https://convex.acme.example ",
      "https://convex.acme.example\n",
    ]) {
      expect(publicHttpsOriginHostOf(rejectedUrl)).toEqual(Option.none());
      expect(verifiedConnectionHostOf(deploymentKeyCredential({ serverUrl: rejectedUrl, hosting: "selfHosted" }))).toEqual(Option.none());
    }
  });

  test("composes with deploymentKeyOf to authorize self-hosted deployment-key origins cleanly", () => {
    const maybeParsed = deploymentKeyOf({
      organization: "acme",
      blob: JSON.stringify({ "server-url": "https://convex.acme.example/", "deploy-key": "d-acme|self-hosted-secret" }),
    });
    expect(Option.isSome(maybeParsed)).toBe(true);
    if (Option.isSome(maybeParsed)) {
      const maybeHost = verifiedConnectionHostOf(maybeParsed.value);
      expect(maybeHost).toEqual(Option.some("convex.acme.example"));
      expect(isHostAllowedForConvexWorker("convex.acme.example")).toBe(false);
      expect(isHostAllowedForConvexWorker("convex.acme.example", maybeHost)).toBe(true);
      expect(isHostAllowedForConvexWorker("evil.acme.example", maybeHost)).toBe(false);
    }

    const maybeLocal = deploymentKeyOf({
      organization: "acme",
      blob: JSON.stringify({ "server-url": "http://127.0.0.1:3210", "deploy-key": "d-acme|local-secret" }),
    });
    expect(Option.isSome(maybeLocal)).toBe(true);
    if (Option.isSome(maybeLocal)) {
      // Local loopback deployment keys are never promoted to a public Worker dynamic host.
      expect(verifiedConnectionHostOf(maybeLocal.value)).toEqual(Option.none());
    }
  });
});

describe("convexServiceUrlOf", () => {
  test("defaults when omitted and accepts valid HTTPS or loopback 127.0.0.1 URLs", () => {
    expect(convexServiceUrlOf(Option.none(), CONVEX_MANAGEMENT_API_URL)).toEqual(Option.some(CONVEX_MANAGEMENT_API_URL));
    expect(convexServiceUrlOf(Option.none(), CONVEX_AUTH_URL)).toEqual(Option.some(CONVEX_AUTH_URL));
    expect(convexServiceUrlOf(Option.some("https://api.convex.dev/v1"), CONVEX_MANAGEMENT_API_URL)).toEqual(Option.some("https://api.convex.dev/v1"));
    expect(convexServiceUrlOf(Option.some("http://127.0.0.1:3210"), CONVEX_AUTH_URL)).toEqual(Option.some("http://127.0.0.1:3210"));
    expect(convexServiceUrlOf(Option.some("http://127.0.0.1:3210/v1"), CONVEX_MANAGEMENT_API_URL)).toEqual(Option.some("http://127.0.0.1:3210/v1"));
  });

  test("rejects insecure non-loopback, credentialed, query/hash, whitespace, and malformed service URLs", () => {
    for (const invalidUrl of [
      "",
      "not-a-url",
      "http://api.convex.dev/v1",
      "http://localhost:3210",
      "http://127.0.0.1",
      "http://127.0.0.1:3210@evil.example",
      "https://user:pass@api.convex.dev/v1",
      "https://@api.convex.dev/v1",
      "https://api.convex.dev/v1?x=1",
      "https://api.convex.dev/v1#frag",
      " https://api.convex.dev/v1",
      "https://api.convex.dev/v1\n",
    ]) {
      expect(convexServiceUrlOf(Option.some(invalidUrl), CONVEX_MANAGEMENT_API_URL)).toEqual(Option.none());
    }
  });
});
