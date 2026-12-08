import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { preflight, release } from "../deploy/cloudflare-release";

const sha = "a".repeat(40);
const id = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
const requiredSecrets = {
  INSPECTOR_ACCESS_AUDIENCE: "fixture-audience",
  INSPECTOR_ACCESS_ISSUER: "https://fixture-team.cloudflareaccess.com",
  INSPECTOR_ACCESS_OPERATOR_EMAIL: "fixture@example.com",
  MEMOIA_PROJECT_KEY: "mka_fixture",
};
const playgroundSecrets = {
  OPENAI_API_KEY: "fixture-$OTHER\nline-two",
  OPENAI_BASE_URL: "https://provider.example.com/v1",
  OPENAI_MODEL: "fixture-model",
};
const env = { ...requiredSecrets, NODE_ENV: "test", GITHUB_SHA: sha, GITHUB_REF: "refs/heads/test", CLOUDFLARE_ACCOUNT_ID: "account", CLOUDFLARE_API_TOKEN: "fixture", CF_TEST_ZONE_ID: "zone", CF_TEST_PUBLIC_ORIGIN: "https://inspector.example.com" } satisfies NodeJS.ProcessEnv;
const secretBindings = (secrets: object) => Object.keys(secrets).map(name => ({ name, type: "secret_text" }));

function mockApi(options: { bypass?: boolean; relatedPath?: boolean; emptyPolicies?: boolean; accessStatus?: number; appInfo?: Record<string, number>; policyInfo?: Record<string, number>; serviceEnvironment?: string | null; service?: string; entrypoint?: string; duplicateService?: boolean; uploadedService?: string; uploadedHttpOrigin?: string; uploadedSecrets?: { name: string; type: string }[] } = {}) {
  const bindings = (uploaded: boolean) => {
    const service = { name: "MEMOIA", type: "service", service: (uploaded ? options.uploadedService : options.service) ?? "memoia-test", ...(options.serviceEnvironment === null ? {} : { environment: options.serviceEnvironment ?? "production" }), ...(options.entrypoint ? { entrypoint: options.entrypoint } : {}) };
    return [
      service,
      ...(options.duplicateService ? [service] : []),
      ...(uploaded && options.uploadedHttpOrigin ? [{ name: "MEMOIA_HTTP_ORIGIN", type: "plain_text", text: options.uploadedHttpOrigin }] : []),
      ...(uploaded ? options.uploadedSecrets ?? secretBindings(requiredSecrets) : []),
    ];
  };
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith("/client/v4/zones/zone/access/") && options.accessStatus) return Response.json({ success: false }, { status: options.accessStatus });
    let result: unknown;
    if (url.pathname.endsWith("/settings")) result = { bindings: bindings(false) };
    else if (url.pathname.endsWith(`/versions/${id}`)) result = { id, resources: { bindings: bindings(true) } };
    else if (url.pathname.endsWith("/subdomain")) result = { enabled: false, previews_enabled: false };
    else if (url.pathname === "/client/v4/zones/zone/access/apps/protected/policies") result = options.emptyPolicies ? [] : [{ decision: options.bypass ? "bypass" : "allow" }];
    else if (url.pathname === "/client/v4/zones/zone/access/apps") result = [
      { id: "protected", type: "self_hosted", domain: "inspector.example.com", destinations: [{ type: "public", uri: "inspector.example.com" }] },
      { id: "unrelated", type: "self_hosted", domain: "*.other.example", destinations: [{ type: "worker", worker_id: "f".repeat(32) }] },
      ...(options.relatedPath ? [{ id: "path", domain: "inspector.example.com/admin" }] : []),
    ];
    else throw new Error(`Unexpected API path ${url.pathname}`);
    const info = url.pathname.endsWith("/access/apps") ? options.appInfo ?? { total_pages: 1 } : options.policyInfo;
    return Response.json({ success: true, result, ...(info ? { result_info: info } : {}) });
  });
}

function fakeRunner(heads: string[], records: object[] = [{ type: "version-upload", worker_name: "memoia-inspector-test", version_id: id }]) {
  const commands: string[][] = [];
  const children: NodeJS.ProcessEnv[] = [];
  const secretUploads: { path: string; payload: unknown; mode: number; dirMode: number }[] = [];
  let checks = 0;
  const run = (file: string, args: string[], childEnv: NodeJS.ProcessEnv) => {
    commands.push([file, ...args]);
    children.push(childEnv);
    if (file === "git") return `${heads[Math.min(checks++, heads.length - 1)]}\trefs/heads/test\n`;
    if (args[1] === "upload") {
      const secretFlag = args.indexOf("--secrets-file");
      if (secretFlag >= 0) {
        const path = args[secretFlag + 1];
        secretUploads.push({ path, payload: JSON.parse(readFileSync(path, "utf8")), mode: statSync(path).mode & 0o777, dirMode: statSync(dirname(path)).mode & 0o777 });
      }
      writeFileSync(childEnv.WRANGLER_OUTPUT_FILE_PATH!, records.map(x => JSON.stringify(x)).join("\n"));
    }
    return "";
  };
  return { run, commands, children, secretUploads };
}

describe("Cloudflare Test release", () => {
  it.each(Object.keys(requiredSecrets))("rejects missing or blank %s before reading Cloudflare", async key => {
    const transport = mockApi();
    for (const value of [undefined, " \t"]) {
      await expect(preflight({ ...env, [key]: value }, transport)).rejects.toThrow(new Error(`Missing required runtime secrets: ${key}`));
    }
    expect(transport).not.toHaveBeenCalled();
  });
  it.each(["invalid-issuer", "http://fixture.example.com", "https://fixture.example.com/", "https://fixture.example.com/private-path"])("rejects invalid Access issuer %s without leaking the input", async issuer => {
    const transport = mockApi();
    await expect(preflight({ ...env, INSPECTOR_ACCESS_ISSUER: issuer }, transport)).rejects.toThrow(new Error("INSPECTOR_ACCESS_ISSUER must be an HTTPS origin"));
    expect(transport).not.toHaveBeenCalled();
  });
  it.each(["operator.example.com", "operator@@example.com", "operator @example.com", "@example.com", "operator@"])("rejects invalid Access operator email %s without leaking the input", async email => {
    const transport = mockApi();
    await expect(preflight({ ...env, INSPECTOR_ACCESS_OPERATOR_EMAIL: email }, transport)).rejects.toThrow(new Error("INSPECTOR_ACCESS_OPERATOR_EMAIL must be a valid email address"));
    expect(transport).not.toHaveBeenCalled();
  });
  it("accepts outer whitespace on the issuer and email as the runtime does", async () => {
    await expect(preflight({
      ...env,
      INSPECTOR_ACCESS_ISSUER: ` ${env.INSPECTOR_ACCESS_ISSUER}\t`,
      INSPECTOR_ACCESS_OPERATOR_EMAIL: ` ${env.INSPECTOR_ACCESS_OPERATOR_EMAIL}\t`,
    }, mockApi())).resolves.toBeUndefined();
  });
  it("checks the specified zone without account Access or zone metadata permissions", async () => {
    const transport = mockApi();
    await expect(preflight(env, transport)).resolves.toBeUndefined();
    expect(transport.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/client/v4/accounts/account/workers/scripts/memoia-inspector-test/settings",
      "/client/v4/accounts/account/workers/scripts/memoia-inspector-test/subdomain",
      "/client/v4/zones/zone/access/apps",
      "/client/v4/zones/zone/access/apps/protected/policies",
    ]);
  });
  it("rejects bypass policies and overlapping hostname rules", async () => {
    await expect(preflight(env, mockApi({ bypass: true }))).rejects.toThrow("authentication");
    await expect(preflight(env, mockApi({ relatedPath: true }))).rejects.toThrow("overlapping");
  });
  it("requires separate Test approval for an uploaded HTTP endpoint", async () => {
    const uploadedHttpOrigin = "https://test-memoia.luvel.app";
    const transport = mockApi({ uploadedHttpOrigin });
    await expect(preflight(env, transport, id)).rejects.toThrow("not the approved Test endpoint");
    await expect(preflight({ ...env, CF_TEST_MEMOIA_HTTP_ORIGIN: uploadedHttpOrigin }, transport, id)).resolves.toBeUndefined();
    await expect(preflight({ ...env, CF_TEST_MEMOIA_HTTP_ORIGIN: uploadedHttpOrigin }, mockApi({ uploadedHttpOrigin: "https://memoia-online.example" }), id)).rejects.toThrow("not the approved Test endpoint");
  });
  it("accepts only the Test Worker's default HTTP service environment", async () => {
    await expect(preflight(env, mockApi({ serviceEnvironment: null }))).resolves.toBeUndefined();
    await expect(preflight(env, mockApi({ serviceEnvironment: "staging" }))).rejects.toThrow("binding");
    await expect(preflight(env, mockApi({ service: "memoia-online" }))).rejects.toThrow("binding");
    await expect(preflight(env, mockApi({ service: "luvel-memoia-test" }))).rejects.toThrow("binding");
    await expect(preflight(env, mockApi({ entrypoint: "Admin" }))).rejects.toThrow("binding");
    await expect(preflight(env, mockApi({ duplicateService: true }))).rejects.toThrow("binding");
  });
  it("fails closed for missing protection, empty policies or unreadable and incomplete Access state", async () => {
    await expect(preflight({ ...env, CF_TEST_PUBLIC_ORIGIN: "https://other.example.com" }, mockApi())).rejects.toThrow("matching Access application");
    await expect(preflight(env, mockApi({ emptyPolicies: true }))).rejects.toThrow("authentication");
    await expect(preflight(env, mockApi({ accessStatus: 403 }))).rejects.toThrow("(403)");
    await expect(preflight(env, mockApi({ appInfo: { total_pages: 2 } }))).rejects.toThrow("incomplete");
  });
  it("rejects partial app and policy lists when total_pages is absent", async () => {
    await expect(preflight(env, mockApi({ appInfo: { page: 1, per_page: 2, total_count: 3 } }))).rejects.toThrow("incomplete");
    await expect(preflight(env, mockApi({ policyInfo: { page: 1, per_page: 1, total_count: 2 } }))).rejects.toThrow("incomplete");
    await expect(preflight(env, mockApi({ policyInfo: { page: 2, total_pages: 1 } }))).rejects.toThrow("incomplete");
    await expect(preflight(env, mockApi({ policyInfo: { per_page: 1 } }))).rejects.toThrow("incomplete");
    await expect(preflight(env, mockApi({ policyInfo: { page: 1, per_page: 1000 } }))).resolves.toBeUndefined();
  });
  it("uploads protected JSON once and deploys the exact version from Wrangler output", async () => {
    const { run, commands, children, secretUploads } = fakeRunner([sha]);
    const secrets = { ...requiredSecrets, ...playgroundSecrets };
    await release({ ...env, ...playgroundSecrets, UNRELATED_SECRET: "fixture-not-for-worker" }, mockApi({ uploadedSecrets: secretBindings(secrets) }), run);
    const wrangler = commands.filter(c => c[0].endsWith("/wrangler"));
    expect(wrangler).toHaveLength(2);
    expect(wrangler[0].slice(1, 6)).toEqual(["versions", "upload", "--env", "test", "--no-x-provision"]);
    expect(wrangler[1].slice(1, 6)).toEqual(["versions", "deploy", `${id}@100`, "--env", "test"]);
    expect(wrangler[0]).toContain("--keep-vars");
    expect(wrangler[0]).toContain("--secrets-file");
    expect(wrangler[1]).not.toContain("--secrets-file");
    expect(wrangler.every(c => c.includes("--env-file"))).toBe(true);
    expect(secretUploads).toEqual([{ path: expect.stringMatching(/\/secrets\.json$/), payload: secrets, mode: 0o600, dirMode: 0o700 }]);
    expect(children).toHaveLength(commands.length);
    for (const child of children) {
      for (const name of Object.keys(secrets)) expect(child).not.toHaveProperty(name);
    }
    expect(existsSync(dirname(secretUploads[0].path))).toBe(false);
  });
  it.each([{}, { OPENAI_API_KEY: playgroundSecrets.OPENAI_API_KEY }])("uploads only supplied Playground secrets", async supplied => {
    const { run, secretUploads } = fakeRunner([sha]);
    const secrets = { ...requiredSecrets, ...supplied };
    const transport = mockApi({ uploadedSecrets: secretBindings(secrets) });
    await release({ ...env, OPENAI_MODEL: " \t", ...supplied }, transport, run);
    expect(secretUploads[0].payload).toEqual(secrets);
  });
  it.each([
    [],
    [{ name: "OPENAI_API_KEY", type: "plain_text" }],
    [{ name: "OPENAI_API_KEY", type: "secret_text" }, { name: "OPENAI_API_KEY", type: "plain_text" }],
  ].map(bindings => ({ bindings })))("refuses activation for missing, mistyped, or duplicated Playground bindings: $bindings", async ({ bindings }) => {
    const { run, commands, secretUploads } = fakeRunner([sha]);
    const transport = mockApi({ uploadedSecrets: [...secretBindings(requiredSecrets), ...bindings] });
    await expect(release({ ...env, OPENAI_API_KEY: playgroundSecrets.OPENAI_API_KEY }, transport, run)).rejects.toThrow(
      new Error("Uploaded version must contain exactly one secret_text binding for OPENAI_API_KEY"),
    );
    expect(commands.filter(c => c[0].endsWith("/wrangler")).map(c => c[2])).toEqual(["upload"]);
    expect(existsSync(dirname(secretUploads[0].path))).toBe(false);
  });
  it("requires all mandatory secret bindings on the uploaded version", async () => {
    const uploadedSecrets = secretBindings(requiredSecrets).filter(binding => binding.name !== "MEMOIA_PROJECT_KEY");
    await expect(preflight(env, mockApi({ uploadedSecrets }), id)).rejects.toThrow("MEMOIA_PROJECT_KEY");
  });
  it.each([{ uploadedService: "memoia-online" }, { uploadedService: "luvel-memoia-test" }, { uploadedHttpOrigin: "https://memoia.luvel.app" }])(
    "does not activate an uploaded version with a wrong or missing Memoia binding: %j",
    async options => {
      const { run, commands } = fakeRunner([sha]);
      await expect(release(env, mockApi(options), run)).rejects.toThrow("Uploaded version MEMOIA");
      expect(commands.filter(c => c[0].endsWith("/wrangler")).map(c => c[2])).toEqual(["upload"]);
    },
  );
  it("does not upload stale candidates or deploy if head changes", async () => {
    const stale = fakeRunner(["c".repeat(40)]);
    await expect(release(env, mockApi(), stale.run)).rejects.toThrow("stale");
    expect(stale.commands.filter(c => c[0].endsWith("/wrangler"))).toHaveLength(0);
    const changed = fakeRunner([sha, "c".repeat(40)]);
    await expect(release(env, mockApi(), changed.run)).rejects.toThrow("stale");
    expect(changed.commands.filter(c => c[0].endsWith("/wrangler"))).toHaveLength(1);
  });
  it("refuses ambiguous upload records", async () => {
    const record = { type: "version-upload", worker_name: "memoia-inspector-test", version_id: id };
    const { run, commands } = fakeRunner([sha], [record, record]);
    await expect(release(env, mockApi(), run)).rejects.toThrow("ambiguous");
    expect(commands.filter(c => c[0].endsWith("/wrangler"))).toHaveLength(1);
  });
});
