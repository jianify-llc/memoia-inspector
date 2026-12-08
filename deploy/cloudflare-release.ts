import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const worker = "memoia-inspector-test";
const memoiaWorker = "memoia-test";
const requiredSecrets = [
  "INSPECTOR_ACCESS_AUDIENCE",
  "INSPECTOR_ACCESS_ISSUER",
  "INSPECTOR_ACCESS_OPERATOR_EMAIL",
  "MEMOIA_PROJECT_KEY",
];
const runtimeSecretKeys = [...requiredSecrets, "OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_MODEL"];
type AccessApp = { id: string; domain?: string; self_hosted_domains?: string[]; type?: string; destinations?: Array<{ type?: string; uri?: string; worker_id?: string; overrides?: unknown[] }> };
type Binding = { name?: string; type?: string; service?: string; environment?: string; entrypoint?: string; text?: string };
type Env = NodeJS.ProcessEnv;
type Fetch = typeof fetch;

function runtimeSecrets(env: Env) {
  const payload: Record<string, string> = {};
  for (const key of runtimeSecretKeys) {
    const value = env[key];
    if (typeof value === "string" && value.trim()) payload[key] = value;
  }
  const missing = requiredSecrets.filter(key => !payload[key]);
  if (missing.length) throw new Error(`Missing required runtime secrets: ${missing.join(", ")}`);

  const issuer = payload.INSPECTOR_ACCESS_ISSUER.trim();
  const url = URL.parse(issuer);
  if (url?.protocol !== "https:" || url.origin !== issuer) {
    throw new Error("INSPECTOR_ACCESS_ISSUER must be an HTTPS origin");
  }
  const email = payload.INSPECTOR_ACCESS_OPERATOR_EMAIL.trim();
  const at = email.indexOf("@");
  if (at <= 0 || at === email.length - 1 || at !== email.lastIndexOf("@") || /\s/.test(email)) {
    throw new Error("INSPECTOR_ACCESS_OPERATOR_EMAIL must be a valid email address");
  }
  return payload;
}

function hostMatches(pattern: string | undefined, host: string) {
  if (!pattern) return false;
  const hostname = pattern.replace(/^https?:\/\//, "").split("/")[0].toLowerCase();
  const escaped = hostname.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(host.toLowerCase());
}

function verifyMemoiaBindings(bindings: Binding[] | undefined, scope: string, allowedHttpOrigin: string | undefined) {
  const [service, duplicateService] = bindings?.filter(b => b.name === "MEMOIA") ?? [];
  // Cloudflare reports the named Worker's default service environment as production.
  if (!service || duplicateService || service.type !== "service" || service.service !== memoiaWorker
    || (service.environment !== undefined && service.environment !== "production") || service.entrypoint) {
    throw new Error(`${scope} MEMOIA binding does not match Test target`);
  }
  const httpOrigins = bindings?.filter(b => b.name === "MEMOIA_HTTP_ORIGIN") ?? [];
  if (httpOrigins.length && (
    httpOrigins.length !== 1 || !allowedHttpOrigin ||
    httpOrigins[0].type !== "plain_text" || httpOrigins[0].text !== allowedHttpOrigin
  )) {
    throw new Error(`${scope} MEMOIA_HTTP_ORIGIN is not the approved Test endpoint`);
  }
}

export async function preflight(env: Env, transport: Fetch = fetch, uploadedVersionId?: string) {
  const secrets = runtimeSecrets(env);
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, CF_TEST_PUBLIC_ORIGIN: origin, CF_TEST_ZONE_ID: zone } = env;
  if (!account || !token || !origin || !zone) throw new Error("Missing Cloudflare preflight configuration");
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin) throw new Error("CF_TEST_PUBLIC_ORIGIN must be an HTTPS origin");
  const allowedHttpOrigin = env.CF_TEST_MEMOIA_HTTP_ORIGIN || undefined;
  if (allowedHttpOrigin) {
    const httpUrl = new URL(allowedHttpOrigin);
    if (httpUrl.protocol !== "https:" || httpUrl.origin !== allowedHttpOrigin) {
      throw new Error("CF_TEST_MEMOIA_HTTP_ORIGIN must be an HTTPS origin");
    }
  }
  const api = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}`;
  async function get(path: string, base = api): Promise<unknown> {
    const response = await transport(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(`Cloudflare preflight failed: ${path} (${response.status})`);
    const body = await response.json() as { success: boolean; result: unknown; result_info?: { total_pages?: number; total_count?: number; page?: number; per_page?: number } };
    if (!body.success || (body.result_info?.total_pages ?? 1) > 1) throw new Error(`Cloudflare preflight incomplete: ${path}`);
    if (Array.isArray(body.result)) {
      const info = body.result_info;
      if ((info?.page !== undefined && info.page !== 1)
        || (info?.total_count !== undefined && info.total_count !== body.result.length)
        || (info?.total_pages === undefined && info?.total_count === undefined && body.result.length >= (info?.per_page ?? 1000))) throw new Error(`Cloudflare preflight incomplete: ${path}`);
    }
    return body.result;
  }
  const workerPath = `/workers/scripts/${worker}`;
  const settings = await get(`${workerPath}/settings`) as { bindings?: Binding[] };
  verifyMemoiaBindings(settings.bindings, "Existing", allowedHttpOrigin);
  if (uploadedVersionId) {
    const version = await get(`${workerPath}/versions/${uploadedVersionId}`) as { id?: string; resources?: { bindings?: Binding[] } };
    if (version.id !== uploadedVersionId) throw new Error("Uploaded version identity mismatch");
    const bindings = version.resources?.bindings;
    verifyMemoiaBindings(bindings, "Uploaded version", allowedHttpOrigin);
    for (const name of Object.keys(secrets)) {
      const [binding, duplicate] = bindings?.filter(binding => binding.name === name) ?? [];
      if (binding?.type !== "secret_text" || duplicate) {
        throw new Error(`Uploaded version must contain exactly one secret_text binding for ${name}`);
      }
    }
  }
  const subdomain = await get(`/workers/scripts/${worker}/subdomain`) as { enabled?: boolean; previews_enabled?: boolean };
  if (subdomain.enabled !== false || subdomain.previews_enabled !== false) throw new Error("workers.dev and preview URLs must already be disabled");
  const zoneApi = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(zone)}`;
  const zoneApps = await get("/access/apps?per_page=1000", zoneApi) as AccessApp[];
  const relevant = zoneApps.filter(app => hostMatches(app.domain, url.host) || app.self_hosted_domains?.some(domain => hostMatches(domain, url.host)) || app.destinations?.some(d => hostMatches(d.uri, url.host)));
  if (relevant.length !== 1) throw new Error("Expected exactly one matching Access application; overlapping rules require manual review");
  const app = relevant[0];
  if (app.type !== "self_hosted" || app.domain !== url.host || app.self_hosted_domains?.some(domain => hostMatches(domain, url.host) && domain !== url.host) || app.destinations?.some(d => (hostMatches(d.uri, url.host) && (d.overrides?.length || d.uri !== url.host)))) throw new Error("Access must protect the whole hostname without overrides");
  const policies = await get(`/access/apps/${encodeURIComponent(app.id)}/policies?per_page=1000`, zoneApi) as Array<{ decision?: string }>;
  if (!policies.length || policies.some(p => p.decision !== "allow" && p.decision !== "deny")) throw new Error("Access policies must require authentication");
  console.log("Cloudflare Test preflight passed; full Access security remains a manual prerequisite");
}

type Runner = (file: string, args: string[], env: Env) => string;
const run: Runner = (file, args, env) => execFileSync(file, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
export async function release(env: Env, transport: Fetch = fetch, runner: Runner = run) {
  const sha = env.GITHUB_SHA;
  if (!sha || !/^[a-f0-9]{40}$/.test(sha) || env.GITHUB_REF !== "refs/heads/test") throw new Error("Expected a Test branch candidate SHA");
  const secrets = runtimeSecrets(env);
  const childEnv: Env = { ...env, CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" };
  for (const key of runtimeSecretKeys) delete childEnv[key];
  const checkHead = () => {
    const head = runner("git", ["ls-remote", "origin", "refs/heads/test"], childEnv).trim().split(/\s+/)[0];
    if (head !== sha) throw new Error("Test head changed; candidate is stale");
  };
  checkHead();
  await preflight(env, transport);
  const dir = mkdtempSync(resolve(tmpdir(), "inspector-release-"));
  try {
    chmodSync(dir, 0o700);
    const emptyEnv = resolve(dir, "empty.env");
    const output = resolve(dir, "wrangler.jsonl");
    const secretsFile = resolve(dir, "secrets.json");
    writeFileSync(emptyEnv, "", { flag: "wx" });
    writeFileSync(secretsFile, JSON.stringify(secrets), { flag: "wx", mode: 0o600 });
    const cli = resolve("node_modules/.bin/wrangler");
    runner(cli, ["versions", "upload", "--env", "test", "--no-x-provision", "--keep-vars", "--env-file", emptyEnv, "--secrets-file", secretsFile, "--message", sha], { ...childEnv, WRANGLER_OUTPUT_FILE_PATH: output });
    const records = readFileSync(output, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    const versions = records.filter(record => record.type === "version-upload" && record.worker_name === worker);
    if (versions.length !== 1 || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(versions[0].version_id)) throw new Error("Uploaded version identity missing or ambiguous");
    checkHead();
    await preflight(env, transport, versions[0].version_id);
    checkHead();
    runner(cli, ["versions", "deploy", `${versions[0].version_id}@100`, "--env", "test", "--env-file", emptyEnv, "--yes", "--message", sha], childEnv);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await release(process.env);
}
