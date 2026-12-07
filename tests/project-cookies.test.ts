import { readProject as getProjectContext, clearProject as clearLocale, saveProject as setLocale } from "@/utils/memoia/project-actions";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { cookies, headers } from "next/headers";
import { GET as getUsage } from "@/app/api/memobase/usage/route";
import { GET as getUsers, POST } from "@/app/api/memobase/user/route";
import { GET as getUserMemories, POST as manageUserMemory } from "@/app/api/memobase/user/[uid]/memories/route";
import { DELETE as forgetProjectUser } from "@/app/api/memobase/user/[uid]/route";
import { POST as deleteSourceMessages } from "@/app/api/memoia/user/[uid]/sources/[source_id]/messages/delete/route";
import { memoiaClient, getMemoiaUser as readScopedUser, prepareMemoiaUser as prepareScopedUser, initializeMemoiaUser as initializeScopedUser } from "@/utils/memoia/client";

import { projectCredentials } from "@/utils/memoia/project-credentials";

vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: vi.fn() }));

const values = new Map<string, string>();
const scope = () => ({ endpoint: values.get("MEMOBASE_INSPECTOR_LOCALE")?.split("|")[0] || "worker", projectId: "project-a" });
const userCookie = () => "MEMOBASE_INSPECTOR_USER_" + createHash("sha256").update(JSON.stringify([scope().endpoint, scope().projectId, ""])).digest("hex");
const getMemoiaUser = () => readScopedUser(scope());
const prepareMemoiaUser = (id: string) => prepareScopedUser(id, scope());
const initializeMemoiaUser = async (id: string) => initializeScopedUser(id, scope(), (await memoiaClient())!);

const setCookie = vi.fn((name: string, value: string) => { values.set(name, value); });
const cookieStore = {
  get: (name: string) => values.has(name) ? { value: values.get(name) } : undefined,
  set: setCookie,
  delete: (name: string) => { values.delete(name); },
};

beforeEach(() => {
  values.clear();
  setCookie.mockClear();
  vi.mocked(getCloudflareContext).mockReset();
  vi.mocked(cookies).mockResolvedValue(cookieStore as never);
});

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("selected project and user memory", () => {
  const userId = "11111111-1111-4111-8111-111111111111";
  const params = { params: Promise.resolve({ uid: userId }) };
  const request = (method: "GET" | "POST", endpoint = "https://one.example", project = "project-a") =>
    new Request("https://inspector.example/api/memobase/user/example/memories", {
      method, headers: { origin: "https://inspector.example", "content-type": "application/json", "x-memoia-endpoint": endpoint, "x-memoia-project": project },
      ...(method === "POST" ? { body: JSON.stringify({ action: "addProfile", content: "value", topic: "t", sub_topic: "s" }) } : {}),
    });

  it("rejects a changed endpoint before calling another Memoia instance", async () => {
    values.set("MEMOBASE_INSPECTOR_LOCALE", "https://two.example|fixture");
    const transport = vi.fn(); vi.stubGlobal("fetch", transport);
    expect((await getUserMemories(request("GET"), params)).status).toBe(409);
    expect((await manageUserMemory(request("POST"), params)).status).toBe(409);
    expect(transport).not.toHaveBeenCalled();
  });

  it("rejects another project with the same user id before reading or writing", async () => {
    values.set("MEMOBASE_INSPECTOR_LOCALE", "https://one.example|fixture");
    const transport = vi.fn().mockImplementation(async () => Response.json({ project_id: "project-b" })); vi.stubGlobal("fetch", transport);
    expect((await getUserMemories(request("GET"), params)).status).toBe(409);
    expect((await manageUserMemory(request("POST"), params)).status).toBe(409);
    expect((await getUsers(request("GET"))).status).toBe(409);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(transport.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);
  });

  it("uses the selected user after confirming the project", async () => {
    values.set("MEMOBASE_INSPECTOR_LOCALE", "https://one.example|fixture");
    const transport = vi.fn().mockResolvedValueOnce(Response.json({ project_id: "project-a" }))
      .mockResolvedValueOnce(Response.json({ id: "22222222-2222-4222-8222-222222222222" }, { status: 201 }));
    vi.stubGlobal("fetch", transport);
    expect((await manageUserMemory(request("POST"), params)).status).toBe(200);
    expect(String(transport.mock.calls[1][0])).toContain(`/api/users/${userId}/profiles`);
    expect(transport.mock.calls[1][1].method).toBe("POST");
  });

  it("prevents user and source deletion after another tab switches the project", async () => {
    values.set("MEMOBASE_INSPECTOR_LOCALE", "https://one.example|fixture");
    const transport = vi.fn().mockImplementation(async () => Response.json({ project_id: "project-b" })); vi.stubGlobal("fetch", transport);
    const headers = { origin: "https://inspector.example", "content-type": "application/json", "x-memoia-endpoint": "https://one.example", "x-memoia-project": "project-a" };
    const user = new Request("https://inspector.example/api/memobase/user/u", { method: "DELETE", headers });
    const messages = new Request("https://inspector.example/api/memoia/user/u/sources/s/messages/delete", { method: "POST", headers, body: JSON.stringify({ message_ids: ["m"], idempotency_key: "key" }) });
    expect((await forgetProjectUser(user, params)).status).toBe(409);
    expect((await deleteSourceMessages(messages, { params: Promise.resolve({ uid: userId, source_id: "s" }) })).status).toBe(409);
    expect(transport.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe("project and playground cookie ownership", () => {
  it("keeps each project's identity isolated when switching connections", async () => {
    await setLocale("https://one.example", "token-one");
    const first = scope();
    await prepareScopedUser("old-user", first);
    await setLocale("https://two.example", "token-two");
    await expect(getMemoiaUser()).rejects.toMatchObject({ code: "USER_NOT_INITIALIZED" });
    await prepareMemoiaUser("new-user");
    expect(await readScopedUser(first)).toBe("old-user");
    expect(await getMemoiaUser()).toBe("new-user");
  });

  it("clears project credentials on disconnect", async () => {
    await setLocale("https://one.example", "token-one");
    await clearLocale();
    expect(await projectCredentials()).toBeNull();
  });

  it("rejects a cross-environment save and keeps the current project intact", async () => {
    vi.mocked(getCloudflareContext).mockReturnValue({ env: { MEMOIA: { fetch: vi.fn() } } } as never);
    await setLocale("worker", "test-key");
    await expect(setLocale("https://online.example", "online-key")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await projectCredentials()).toEqual({ endpoint: "worker", key: "test-key" });
  });

  it("accepts the configured HTTP endpoint alongside the Worker", async () => {
    vi.mocked(getCloudflareContext).mockReturnValue({ env: { MEMOIA: { fetch: vi.fn() } } } as never);
    vi.stubEnv("MEMOIA_HTTP_ORIGIN", "https://memoia-test.example");
    await setLocale("https://memoia-test.example/", "test-key");
    expect(await projectCredentials()).toEqual({ endpoint: "https://memoia-test.example", key: "test-key" });
    await expect(setLocale("https://memoia-online.example", "online-key")).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("rejects another environment in standalone mode when an origin is configured", async () => {
    vi.stubEnv("MEMOIA_HTTP_ORIGIN", "https://production.example");
    await setLocale("https://production.example", "production-key");
    await expect(setLocale("https://test.example", "test-key")).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(await projectCredentials()).toEqual({ endpoint: "https://production.example", key: "production-key" });
  });

  it("treats an old cross-environment cookie as disconnected everywhere", async () => {
    vi.mocked(getCloudflareContext).mockReturnValue({ env: { MEMOIA: { fetch: vi.fn() } } } as never);
    vi.stubEnv("MEMOIA_HTTP_ORIGIN", "https://test.example");
    values.set("MEMOBASE_INSPECTOR_LOCALE", "https://test.example|old-key");
    values.set("MEMOIA_INSPECTOR_CONNECTION", "https://online.example|other-key");
    values.set(userCookie(), "old-user");
    const transport = vi.fn(); vi.stubGlobal("fetch", transport);
    expect(await projectCredentials()).toBeNull();
    expect((await getUsage(new Request("https://inspector.example/api/memobase/usage", { headers: { "x-memoia-endpoint": "worker", "x-memoia-project": "project-a" } }))).status).toBe(401);
    expect(transport).not.toHaveBeenCalled();
  });

  it("disconnects a stale standalone cookie when the fixed environment changes", async () => {
    vi.stubEnv("MEMOIA_HTTP_ORIGIN", "https://production.example");
    values.set("MEMOBASE_INSPECTOR_LOCALE", "https://test.example|old-key");
    values.set(userCookie(), "old-user");
    const transport = vi.fn(); vi.stubGlobal("fetch", transport);
    expect(await projectCredentials()).toBeNull();
    expect((await getUsage(new Request("https://inspector.example/api/memobase/usage", { headers: { "x-memoia-endpoint": "worker", "x-memoia-project": "project-a" } }))).status).toBe(401);
    expect(transport).not.toHaveBeenCalled();
  });

  it("routes the Test project SDK request only through the binding", async () => {
    const networkFetch = vi.fn(); vi.stubGlobal("fetch", networkFetch);
    const boundFetch = vi.fn().mockResolvedValueOnce(Response.json({ project_id: "project-a" })).mockResolvedValueOnce(Response.json({ usages: [] }));
    vi.mocked(getCloudflareContext).mockReturnValue({ env: { MEMOIA: { fetch: boundFetch } } } as never);
    await setLocale("worker", "test-key");
    expect((await getUsage(new Request("https://inspector.example/api/memobase/usage", { headers: { "x-memoia-endpoint": "worker", "x-memoia-project": "project-a" } }))).status).toBe(200);
    expect(boundFetch).toHaveBeenCalledWith(expect.stringContaining("https://memoia.invalid/api/project/usage"), expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer test-key" }),
    }));
    expect(networkFetch).not.toHaveBeenCalled();
  });
});


const uid = "11111111-1111-4111-8111-111111111111";
const missing = () => Response.json({ detail: { code: "NOT_FOUND", retryable: false } }, { status: 404 });
const unknownWrite = () => Response.json({ detail: { code: "internal_error", retryable: true } }, { status: 500 });

it("read and identity preparation never send a Memoia write", async () => {
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://fixture.invalid|fixture-only");
  const transport = vi.fn(); vi.stubGlobal("fetch", transport);
  await expect(getMemoiaUser()).rejects.toMatchObject({ code: "USER_NOT_INITIALIZED" });
  expect(await prepareMemoiaUser(uid)).toBe(uid);
  expect(await prepareMemoiaUser("22222222-2222-4222-8222-222222222222")).toBe(uid);
  expect(await getMemoiaUser()).toBe(uid);
  expect(transport).not.toHaveBeenCalled();
});

it("unknown create retains its ID; refresh only reads; explicit recovery reuses the same ID", async () => {
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://fixture.invalid|fixture-only");
  const transport = vi.fn(); vi.stubGlobal("fetch", transport);
  await prepareMemoiaUser(uid);
  transport.mockResolvedValueOnce(missing()).mockResolvedValueOnce(unknownWrite()).mockResolvedValueOnce(missing());
  await expect(initializeMemoiaUser(uid)).rejects.toMatchObject({ outcome: "unknown" });
  expect(await getMemoiaUser()).toBe(uid);
  expect(transport).toHaveBeenCalledTimes(3);
  transport.mockResolvedValueOnce(missing()).mockResolvedValueOnce(Response.json({ id: uid }, { status: 201 }));
  expect(await initializeMemoiaUser(uid)).toBe(uid);
  const writes = transport.mock.calls.filter(([, options]) => options.method === "POST");
  expect(writes).toHaveLength(2);
  expect(writes.map(([, options]) => JSON.parse(options.body))).toEqual([{ id: uid }, { id: uid }]);
});

it.each(["unknown", "conflict"])("%s create is confirmed only by reading its stable ID", async kind => {
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://fixture.invalid|fixture-only");
  const transport = vi.fn(); vi.stubGlobal("fetch", transport);
  await prepareMemoiaUser(uid);
  const createResult = kind === "unknown" ? unknownWrite() : Response.json({ detail: { code: "user_exists", retryable: false } }, { status: 409 });
  transport.mockResolvedValueOnce(missing()).mockResolvedValueOnce(createResult).mockResolvedValueOnce(Response.json({ data: {} }));
  expect(await initializeMemoiaUser(uid)).toBe(uid);
  expect(transport.mock.calls.map(([, options]) => options.method)).toEqual(["GET", "POST", "GET"]);
  expect(String(transport.mock.calls[2][0])).toContain(uid);
});

it("project or user changes reject stale initialization before network I/O", async () => {
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://fixture.invalid|fixture-only");
  values.set(userCookie(), "22222222-2222-4222-8222-222222222222");
  const transport = vi.fn(); vi.stubGlobal("fetch", transport);
  await expect(initializeMemoiaUser(uid)).rejects.toMatchObject({ code: "USER_CHANGED" });
  expect(transport).not.toHaveBeenCalled();
});


it.each(["{", "null", '{"action":"prepare","id":"not-an-id"}', '{"action":"unknown","id":"11111111-1111-4111-8111-111111111111"}'])("initialization rejects invalid input without network I/O: %s", async body => {
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://fixture.invalid|fixture-only");
  const transport = vi.fn(); vi.stubGlobal("fetch", transport);
  const response = await POST(new Request("https://inspector.example/api/memobase/user", { method: "POST", headers: { origin: "https://inspector.example", "content-type": "application/json" }, body }));
  expect(response.status).toBe(400);
  expect(transport).not.toHaveBeenCalled();
  expect(values.has(userCookie())).toBe(false);
});

it("prepare acknowledges the cookie before initialize can issue a remote write", async () => {
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://fixture.invalid|fixture-only");
  const transport = vi.fn(); vi.stubGlobal("fetch", transport);
  const request = (action: string) => new Request("https://inspector.example/api/memobase/user", { method: "POST", headers: { origin: "https://inspector.example", "content-type": "application/json", "x-memoia-endpoint": "https://fixture.invalid", "x-memoia-project": "project-a" }, body: JSON.stringify({ action, id: uid }) });
  transport.mockImplementation(async () => Response.json({ project_id: "project-a" }));
  expect((await POST(request("initialize"))).status).toBe(409);
  expect(transport).toHaveBeenCalledTimes(1);
  expect((await POST(request("prepare"))).status).toBe(200);
  expect(values.get(userCookie())).toBe(uid);
  expect(transport).toHaveBeenCalledTimes(2);
  transport.mockResolvedValueOnce(Response.json({ project_id: "project-a" })).mockResolvedValueOnce(missing()).mockResolvedValueOnce(Response.json({ id: uid }, { status: 201 }));
  expect((await POST(request("initialize"))).status).toBe(200);
  expect(transport.mock.calls.map(([, options]) => options.method)).toEqual(["GET", "GET", "GET", "GET", "POST"]);
});


it("keeps the SDK write budget for a normal operation lasting more than ten seconds", async () => {
  vi.useFakeTimers();
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://fixture.invalid|fixture-only");
  const transport = vi.fn((_url: unknown, options: RequestInit) => new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(Response.json({ id: uid }, { status: 201 })), 15_000);
    options.signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    }, { once: true });
  }));
  vi.stubGlobal("fetch", transport);
  const client = await memoiaClient();
  const result = expect(client!.createUser({ id: uid })).resolves.toMatchObject({ id: uid });
  await vi.advanceTimersByTimeAsync(15_000);
  await result;
  expect(transport).toHaveBeenCalledTimes(1);
});

describe("Access-managed project", () => {
  const issuer = "https://inspector-fixtures.cloudflareaccess.com";
  const audience = "inspector-test";
  const fixtureKey = "mka_fixture";
  let assertion: (options?: { audience?: string; expires?: number; subject?: string; email?: string }) => Promise<string>;
  const bindingFetch = vi.fn();

  beforeEach(async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...await exportJWK(publicKey), kid: "fixture", alg: "RS256" };
    assertion = (options = {}) => new SignJWT({ email: options.email ?? "operator@example.invalid", type: "app" })
      .setProtectedHeader({ alg: "RS256", kid: "fixture" })
      .setIssuer(issuer).setAudience(options.audience ?? audience)
      .setSubject(options.subject ?? "first-operator").setExpirationTime(options.expires ?? "5m")
      .sign(privateKey);
    vi.stubEnv("MEMOIA_PROJECT_KEY", fixtureKey);
    vi.stubEnv("INSPECTOR_ACCESS_ISSUER", issuer);
    vi.stubEnv("INSPECTOR_ACCESS_AUDIENCE", audience);
    vi.stubEnv("INSPECTOR_ACCESS_OPERATOR_EMAIL", "operator@example.invalid");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ keys: [jwk] })));
    vi.mocked(getCloudflareContext).mockReturnValue({ env: { MEMOIA: { fetch: bindingFetch } } } as never);
    bindingFetch.mockReset().mockImplementation(async () => Response.json({ project_id: "project-a" }));
    vi.mocked(headers).mockResolvedValue(new Headers() as never);
  });

  it("fails closed without an Access assertion or Service Binding, even with a project cookie", async () => {
    values.set("MEMOIA_INSPECTOR_CONNECTION", "worker|manual-key");
    await expect(getProjectContext()).rejects.toMatchObject({ status: 401 });
    expect((await getUsage(new Request("https://inspector.example/api/memobase/usage", { headers: { "x-memoia-endpoint": "worker", "x-memoia-project": "project-a" } }))).status).toBe(401);
    vi.mocked(getCloudflareContext).mockReturnValue({ env: {} } as never);
    await expect(getProjectContext()).rejects.toMatchObject({ status: 503 });
    vi.mocked(getCloudflareContext).mockReturnValue({ env: { MEMOIA: { fetch: bindingFetch } } } as never);
    vi.stubEnv("MEMOIA_PROJECT_KEY", "management-token-fixture");
    await expect(getProjectContext()).rejects.toMatchObject({ status: 503 });
    expect(bindingFetch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("verifies operator, audience and expiry and never returns the managed key", async () => {
    const setAssertion = (jwt: string) => vi.mocked(headers).mockResolvedValue(new Headers({ "cf-access-jwt-assertion": jwt }) as never);
    setAssertion(await assertion({ audience: "another-inspector" }));
    await expect(getProjectContext()).rejects.toMatchObject({ status: 401 });
    setAssertion(await assertion({ email: "signed-but-not-authorized@example.invalid" }));
    await expect(getProjectContext()).rejects.toMatchObject({ status: 401 });
    setAssertion(await assertion({ expires: 1 }));
    await expect(getProjectContext()).rejects.toMatchObject({ status: 401 });
    expect(bindingFetch).not.toHaveBeenCalled();

    const valid = await assertion();
    const [header, claims, signature] = valid.split(".");
    const wrongFirstCharacter = signature[0] === "A" ? "B" : "A";
    setAssertion([header, claims, wrongFirstCharacter + signature.slice(1)].join("."));
    await expect(getProjectContext()).rejects.toMatchObject({ status: 401 });
    expect(bindingFetch).not.toHaveBeenCalled();
    setAssertion(valid);
    values.set("MEMOIA_INSPECTOR_CONNECTION", "worker|manual-key");
    values.set("MEMOBASE_INSPECTOR_USER", "old-manual-user");
    await expect(getProjectContext()).resolves.toEqual({ endpoint: "worker", projectId: "project-a", token: "", sampleImportEnabled: false });
    vi.stubEnv("INSPECTOR_ENABLE_SAMPLE_IMPORT", "true");
    await expect(getProjectContext()).resolves.toEqual({ endpoint: "worker", projectId: "project-a", token: "", sampleImportEnabled: true });
    vi.stubEnv("INSPECTOR_ENABLE_SAMPLE_IMPORT", "false");
    await expect(getProjectContext()).resolves.toEqual({ endpoint: "worker", projectId: "project-a", token: "", sampleImportEnabled: false });
    expect(bindingFetch).toHaveBeenCalledTimes(3);
    const [input, init] = bindingFetch.mock.calls[0];
    expect(new Headers(init?.headers ?? input.headers).get("authorization")).toBe("Bearer " + fixtureKey);
    await expect(setLocale("worker", "manual-key")).rejects.toMatchObject({ status: 409 });

    await expect(getMemoiaUser()).rejects.toMatchObject({ code: "USER_NOT_INITIALIZED" });
    await expect(prepareMemoiaUser("first-user")).resolves.toBe("first-user");
    await expect(getMemoiaUser()).resolves.toBe("first-user");
    setAssertion(await assertion({ subject: "second-operator" }));
    await expect(getMemoiaUser()).rejects.toMatchObject({ code: "USER_NOT_INITIALIZED" });
  });
});
it("rejects stale config and all Playground phases before writing to a different project with the same user", async () => {
  const { PUT: saveConfig } = await import("@/app/api/memobase/config/route");
  const { DELETE: reset } = await import("@/app/api/memobase/user/route");
  const { POST: saveTurn } = await import("@/app/api/memobase/insert/route");
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://fixture.invalid|fixture-only");
  values.set(userCookie(), uid);
  const transport = vi.fn().mockImplementation(async () => Response.json({ project_id: "project-b" }));
  vi.stubGlobal("fetch", transport);
  const headers = { origin: "https://inspector.example", "content-type": "application/json", "x-memoia-endpoint": "https://fixture.invalid", "x-memoia-project": "project-a", "x-memoia-user": uid };
  const request = (body: object, method = "POST") => new Request("https://inspector.example/api", { method, headers, body: JSON.stringify(body) });
  expect((await saveConfig(request({ config: "old page" }, "PUT"))).status).toBe(409);
  expect((await POST(request({ action: "prepare", id: uid }))).status).toBe(409);
  expect((await POST(request({ action: "initialize", id: uid }))).status).toBe(409);
  expect((await reset(new Request("https://inspector.example/api", { method: "DELETE", headers }))).status).toBe(409);
  for (const action of ["append", "append-status", "seal", "status", "retry"]) {
    expect((await saveTurn(request({ action, session_id: uid, idempotency_key: "fixed", append_operation_id: uid }))).status).toBe(409);
  }
  expect(values.get(userCookie())).toBe(uid);
  expect(transport).toHaveBeenCalledTimes(9);
  expect(transport.mock.calls.every(([, options]) => options.method === "GET")).toBe(true);
});

it("rejects reset when the same project now has a different Playground user", async () => {
  const { DELETE: reset } = await import("@/app/api/memobase/user/route");
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://fixture.invalid|fixture-only");
  values.set(userCookie(), "22222222-2222-4222-8222-222222222222");
  const transport = vi.fn().mockResolvedValue(Response.json({ project_id: "project-a" })); vi.stubGlobal("fetch", transport);
  const response = await reset(new Request("https://inspector.example/api", { method: "DELETE", headers: { origin: "https://inspector.example", "x-memoia-endpoint": "https://fixture.invalid", "x-memoia-project": "project-a", "x-memoia-user": uid } }));
  expect(response.status).toBe(409);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(values.get(userCookie())).not.toBe(uid);
});


it("rejects the first chat from a stale project before reading the user or invoking the model", async () => {
  const { POST: chat } = await import("@/app/api/chat/route");
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://fixture.invalid|fixture-only");
  values.set(userCookie(), uid);
  vi.stubEnv("OPENAI_API_KEY", "fixture"); vi.stubEnv("OPENAI_BASE_URL", "https://provider.invalid"); vi.stubEnv("OPENAI_MODEL", "fixture");
  const transport = vi.fn().mockImplementation(async () => Response.json({ project_id: "project-b" })); vi.stubGlobal("fetch", transport);
  const response = await chat(new Request("https://inspector.example/api/chat", { method: "POST", headers: { origin: "https://inspector.example", "content-type": "application/json" }, body: JSON.stringify({ endpoint: "https://fixture.invalid", projectId: "project-a", userId: uid, session_id: uid, request_id: uid, messages: [{ role: "user", content: "hello", unstable_id: "m1" }] }) }));
  expect(response.status).toBe(409);
  expect(transport).toHaveBeenCalledTimes(1);
  expect(String(transport.mock.calls[0][0])).toContain("/api/project/identity");
});


it("binds project administration to the displayed root connection while keeping the explicit target", async () => {
  const { PATCH } = await import("@/app/api/memoia/projects/[project_id]/route");
  values.set("MEMOBASE_INSPECTOR_LOCALE", "https://b.example|fixture");
  const transport = vi.fn().mockImplementation(async () => Response.json({ project_id: "__root__" })); vi.stubGlobal("fetch", transport);
  const params = { params: Promise.resolve({ project_id: "shared-target" }) };
  const request = (endpoint: string) => new Request("https://inspector.example/api", { method: "PATCH", headers: { origin: "https://inspector.example", "content-type": "application/json", "x-memoia-endpoint": endpoint, "x-memoia-project": "__root__" }, body: JSON.stringify({ status: "suspended" }) });
  expect((await PATCH(request("https://a.example"), params)).status).toBe(409);
  expect(transport).not.toHaveBeenCalled();
  transport.mockImplementation(async (_url, options) => options.method === "GET" ? Response.json({ project_id: "__root__" }) : Response.json({ project_id: "shared-target", status: "suspended", created_at: "2026-01-01T00:00:00Z" }));
  expect((await PATCH(request("https://b.example"), params)).status).toBe(200);
  expect(transport).toHaveBeenCalledTimes(2);
  expect(String(transport.mock.calls[1][0])).toContain("/api/projects/shared-target");
  expect(transport.mock.calls[1][1].method).toBe("PATCH");
});


it("a late reset response deletes only its initiating project's identity cookie", async () => {
  const { DELETE: reset } = await import("@/app/api/memobase/user/route");
  const first = { endpoint: "https://a.example", projectId: "project-a" };
  const second = { endpoint: "https://b.example", projectId: "project-b" };
  await setLocale(first.endpoint, "token-a");
  await prepareScopedUser(uid, first);
  let finishReset!: (response: Response) => void;
  const transport = vi.fn().mockResolvedValueOnce(Response.json({ project_id: first.projectId }))
    .mockImplementationOnce(() => new Promise<Response>(resolve => { finishReset = resolve; }));
  vi.stubGlobal("fetch", transport);
  const pending = reset(new Request("https://inspector.example/api/memobase/user", { method: "DELETE", headers: {
    origin: "https://inspector.example", "x-memoia-endpoint": first.endpoint, "x-memoia-project": first.projectId, "x-memoia-user": uid,
  } }));
  await vi.waitFor(() => expect(finishReset).toBeTypeOf("function"));
  await setLocale(second.endpoint, "token-b");
  const secondUser = "22222222-2222-4222-8222-222222222222";
  await prepareScopedUser(secondUser, second);
  finishReset(Response.json({ user_id: uid, forgotten: true }));
  expect((await pending).status).toBe(200);
  await expect(readScopedUser(first)).rejects.toMatchObject({ code: "USER_NOT_INITIALIZED" });
  expect(await readScopedUser(second)).toBe(secondUser);
});
