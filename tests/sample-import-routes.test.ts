import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { cookies, headers } from "next/headers";

vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: vi.fn() }));

import { POST as createUser } from "@/app/api/memoia/user/route";
import { POST as importBlob } from "@/app/api/memoia/user/[uid]/blobs/route";
import { POST as flushBlob } from "@/app/api/memoia/user/[uid]/blobs/flush/route";
import { GET as getMaintenance, POST as flushUser } from "@/app/api/memoia/user/[uid]/maintenance/route";
import { POST as queryFacts } from "@/app/api/memoia/user/[uid]/facts/query/route";
import { GET as listUsageEvents } from "@/app/api/memoia/usage/events/route";
import { POST as legacyInsert } from "@/app/api/memobase/insert/route";
import { POST as chatPost } from "@/app/api/chat/route";
import { signChain } from "@/lib/playground-chain";

const origin = "https://inspector.example";
const endpoint = "https://memoia.example";
const projectId = "luvel-test";
const uid = "11111111-1111-4111-8111-111111111111";
const appendOpId = "22222222-2222-4222-8222-222222222222";
const factOpId = "33333333-3333-4333-8333-333333333333";
const maintOpId = "44444444-4444-4444-8444-444444444444";
const sourceId = "accept:20261207T044451Z-ab12";
const uidParams = { params: Promise.resolve({ uid }) };

const cookieValues = new Map<string, string>();
const setCookie = vi.fn((name: string, value: string) => { cookieValues.set(name, value); });
const cookieStore = {
  get: (name: string) => (cookieValues.has(name) ? { value: cookieValues.get(name) } : undefined),
  set: setCookie,
  delete: (name: string) => { cookieValues.delete(name); },
};

const scopeHeaders = (overrides: Record<string, string | undefined> = {}) => {
  const base: Record<string, string> = {
    origin,
    "content-type": "application/json",
    "x-memoia-endpoint": endpoint,
    "x-memoia-project": projectId,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete base[key];
    else base[key] = value;
  }
  return base;
};

const sampleImportBody = {
  source_id: sourceId,
  idempotency_key: "accept:append:1",
  messages: [
    {
      message_id: "msg-1",
      role: "user",
      content: "I moved to Kyoto in April 2026.",
      occurred_at: "2026-12-07T04:44:51Z",
      time_zone: "Asia/Shanghai",
      visual_description: "A street photo of Kyoto",
    },
  ],
  metadata: { suite: "smoke" },
  maintenance_reasoning_effort: "medium",
};

const sampleFlushBody = {
  blob_id: sourceId,
  idempotency_key: "accept:fact:1",
  append_operation_ids: [appendOpId],
};

const sampleMaintBody = {
  idempotency_key: "accept:maint:1",
};

let transport: ReturnType<typeof vi.fn>;

beforeEach(() => {
  cookieValues.clear();
  cookieValues.set("MEMOBASE_INSPECTOR_LOCALE", `${endpoint}|fixture-key`);
  setCookie.mockClear();
  vi.mocked(getCloudflareContext).mockReset();
  vi.mocked(cookies).mockResolvedValue(cookieStore as never);
  vi.mocked(headers).mockResolvedValue(new Headers() as never);
  transport = vi.fn();
  vi.stubGlobal("fetch", transport);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function mockIdentity(id = projectId) {
  transport.mockResolvedValueOnce(Response.json({ project_id: id }));
}

describe("INSPECTOR_ENABLE_SAMPLE_IMPORT fail-closed gate", () => {
  it.each([undefined, "", "false", "1", "TRUE", " true "])(
    "returns 403 SAMPLE_IMPORT_DISABLED on all 4 write routes when switch is %j",
    async (value) => {
      if (value === undefined) delete process.env.INSPECTOR_ENABLE_SAMPLE_IMPORT;
      else vi.stubEnv("INSPECTOR_ENABLE_SAMPLE_IMPORT", value);

      const responses = await Promise.all([
        createUser(new Request(`${origin}/api/memoia/user`, { method: "POST", headers: scopeHeaders(), body: JSON.stringify({ id: uid }) })),
        importBlob(new Request(`${origin}/api/memoia/user/${uid}/blobs`, { method: "POST", headers: scopeHeaders(), body: JSON.stringify(sampleImportBody) }), uidParams),
        flushBlob(new Request(`${origin}/api/memoia/user/${uid}/blobs/flush`, { method: "POST", headers: scopeHeaders(), body: JSON.stringify(sampleFlushBody) }), uidParams),
        flushUser(new Request(`${origin}/api/memoia/user/${uid}/maintenance`, { method: "POST", headers: scopeHeaders(), body: JSON.stringify(sampleMaintBody) }), uidParams),
      ]);

      for (const response of responses) {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ code: 403, data: null, message: "SAMPLE_IMPORT_DISABLED" });
      }
      expect(transport).not.toHaveBeenCalled();
    }
  );

  it("keeps read-only query routes and maintenance GET available when switch is unset", async () => {
    delete process.env.INSPECTOR_ENABLE_SAMPLE_IMPORT;
    const factPayload = { facts: [] };
    const usagePayload = { project_id: projectId, events: [], next_cursor: null };
    const maintPayload = { pending_blob_count: 0, flushes: [] };

    mockIdentity();
    transport.mockResolvedValueOnce(Response.json(factPayload));
    const factsRes = await queryFacts(
      new Request(`${origin}/api/memoia/user/${uid}/facts/query`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify({ limit: 10 }),
      }),
      uidParams
    );
    expect(factsRes.status).toBe(200);
    expect((await factsRes.json()).data).toEqual(factPayload);

    mockIdentity();
    transport.mockResolvedValueOnce(Response.json(usagePayload));
    const usageRes = await listUsageEvents(
      new Request(`${origin}/api/memoia/usage/events?date=2026-12-07`, {
        headers: { "x-memoia-endpoint": endpoint, "x-memoia-project": projectId },
      })
    );
    expect(usageRes.status).toBe(200);
    expect((await usageRes.json()).data).toEqual(usagePayload);

    mockIdentity();
    transport.mockResolvedValueOnce(Response.json(maintPayload));
    const maintRes = await getMaintenance(
      new Request(`${origin}/api/memoia/user/${uid}/maintenance`, {
        headers: { "x-memoia-endpoint": endpoint, "x-memoia-project": projectId },
      }),
      uidParams
    );
    expect(maintRes.status).toBe(200);
    expect((await maintRes.json()).data).toEqual(maintPayload);
  });
});

describe("sample import & diagnostic routes when enabled", () => {
  beforeEach(() => {
    vi.stubEnv("INSPECTOR_ENABLE_SAMPLE_IMPORT", "true");
  });

  it("POST /api/memoia/user creates a user statelessly and validates input", async () => {
    mockIdentity();
    transport.mockResolvedValueOnce(Response.json({ id: uid }, { status: 201 }));
    const res = await createUser(
      new Request(`${origin}/api/memoia/user`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify({ id: uid, data: { note: "test" } }),
      })
    );
    expect(res.status).toBe(201);
    expect((await res.json()).data).toEqual({ id: uid });
    expect(String(transport.mock.calls[1][0])).toBe(`${endpoint}/api/users`);
    expect(JSON.parse(String(transport.mock.calls[1][1].body))).toEqual({ id: uid, data: { note: "test" } });
    expect(setCookie).not.toHaveBeenCalled();

    for (const invalid of [{}, { id: null }, { id: "not-a-uuid" }]) {
      transport.mockClear();
      mockIdentity();
      const badId = await createUser(
        new Request(`${origin}/api/memoia/user`, {
          method: "POST",
          headers: scopeHeaders(),
          body: JSON.stringify(invalid),
        })
      );
      expect(badId.status).toBe(400);
      expect((await badId.json()).message).toBe("INVALID_INPUT");
      expect(transport).toHaveBeenCalledTimes(1);
    }

    mockIdentity();
    const extraKey = await createUser(
      new Request(`${origin}/api/memoia/user`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify({ id: uid, extra: true }),
      })
    );
    expect(extraKey.status).toBe(400);

    mockIdentity();
    const wrongType = await createUser(
      new Request(`${origin}/api/memoia/user`, {
        method: "POST",
        headers: scopeHeaders({ "content-type": "text/plain" }),
        body: "{}",
      })
    );
    expect(wrongType.status).toBe(415);
  });

  it.each([".", "..", "bad/slash", "bad\\slash", "a\u0000b", "a\u007fb", "bad\ud800"])(
    "rejects unaddressable path segments %j before the upstream write",
    async (segment) => {
      const cases = [
        [importBlob, "blobs", { ...sampleImportBody, source_id: segment }],
        [importBlob, "blobs", { ...sampleImportBody, idempotency_key: segment }],
        [flushBlob, "blobs/flush", { ...sampleFlushBody, blob_id: segment }],
        [flushBlob, "blobs/flush", { ...sampleFlushBody, idempotency_key: segment }],
        [flushUser, "maintenance", { ...sampleMaintBody, idempotency_key: segment }],
      ] as const;
      for (const [route, path, input] of cases) {
        transport.mockClear();
        mockIdentity();
        const invalid = await route(new Request(`${origin}/api/memoia/user/${uid}/${path}`, {
          method: "POST",
          headers: scopeHeaders(),
          body: JSON.stringify(input),
        }), uidParams);
        expect(invalid.status).toBe(400);
        expect((await invalid.json()).message).toBe("INVALID_INPUT");
        expect(transport).toHaveBeenCalledTimes(1);
      }
    }
  );

  it("requires a strict UUID in the sample user paths", async () => {
    const invalidUid = "11111111-1111-4111-7111-111111111111";
    const cases = [
      [importBlob, "blobs", sampleImportBody],
      [flushBlob, "blobs/flush", sampleFlushBody],
      [flushUser, "maintenance", sampleMaintBody],
      [queryFacts, "facts/query", {}],
    ] as const;
    for (const [route, path, input] of cases) {
      transport.mockClear();
      mockIdentity();
      const result = await route(new Request(`${origin}/api/memoia/user/${invalidUid}/${path}`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify(input),
      }), { params: Promise.resolve({ uid: invalidUid }) });
      expect(result.status).toBe(400);
      expect((await result.json()).message).toBe("INVALID_INPUT");
      expect(transport).toHaveBeenCalledTimes(1);
    }
  });

  it("POST /api/memoia/user/[uid]/blobs forwards full ImportSource without chain_receipt and never replays unknown outcomes", async () => {
    const stagedOp = {
      operation_id: appendOpId,
      kind: "append",
      status: "staged",
      source_id: sourceId,
      blob_id: sourceId,
      result: null,
      error: null,
    };
    mockIdentity();
    transport.mockResolvedValueOnce(Response.json(stagedOp, { status: 202 }));
    const res = await importBlob(
      new Request(`${origin}/api/memoia/user/${uid}/blobs`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify(sampleImportBody),
      }),
      uidParams
    );
    expect(res.status).toBe(202);
    expect((await res.json()).data).toEqual(stagedOp);
    expect(String(transport.mock.calls[1][0])).toBe(`${endpoint}/api/users/${uid}/blobs`);
    expect(JSON.parse(String(transport.mock.calls[1][1].body))).toEqual(sampleImportBody);

    // 503 on write preserves status 503 + OUTCOME_UNKNOWN with single attempt (no replay).
    transport.mockReset();
    mockIdentity();
    transport.mockResolvedValueOnce(
      Response.json({ detail: { code: "service_unavailable", retryable: true } }, { status: 503 })
    );
    const unknown = await importBlob(
      new Request(`${origin}/api/memoia/user/${uid}/blobs`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify(sampleImportBody),
      }),
      uidParams
    );
    expect(unknown.status).toBe(503);
    expect((await unknown.json()).message).toBe("OUTCOME_UNKNOWN");
    expect(transport).toHaveBeenCalledTimes(2);

    // Invalid body rejected before upstream POST.
    transport.mockReset();
    mockIdentity();
    const invalid = await importBlob(
      new Request(`${origin}/api/memoia/user/${uid}/blobs`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify({ ...sampleImportBody, messages: [] }),
      }),
      uidParams
    );
    expect(invalid.status).toBe(400);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("POST /api/memoia/user/[uid]/blobs/flush forwards blob_id in query and preserves idempotency boundary", async () => {
    const processingOp = {
      operation_id: factOpId,
      kind: "fact_flush",
      status: "processing",
      source_id: sourceId,
      blob_id: sourceId,
      result: null,
      error: null,
    };
    mockIdentity();
    transport.mockResolvedValueOnce(Response.json(processingOp, { status: 202 }));
    const res = await flushBlob(
      new Request(`${origin}/api/memoia/user/${uid}/blobs/flush`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify(sampleFlushBody),
      }),
      uidParams
    );
    expect(res.status).toBe(202);
    expect((await res.json()).data).toEqual(processingOp);
    const url = new URL(String(transport.mock.calls[1][0]));
    expect(url.origin).toBe(endpoint);
    expect(url.pathname).toBe(`/api/users/${uid}/blobs/flush`);
    expect(transport.mock.calls[1][1].method).toBe("POST");
    expect([...url.searchParams]).toEqual([["blob_id", sourceId]]);
    expect(JSON.parse(String(transport.mock.calls[1][1].body))).toEqual({
      idempotency_key: "accept:fact:1",
      append_operation_ids: [appendOpId],
    });

    // Reject slash in blob_id with 400 (never 502 TypeError).
    transport.mockReset();
    mockIdentity();
    const badBlob = await flushBlob(
      new Request(`${origin}/api/memoia/user/${uid}/blobs/flush`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify({ ...sampleFlushBody, blob_id: "bad/slash" }),
      }),
      uidParams
    );
    expect(badBlob.status).toBe(400);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("POST /api/memoia/user/[uid]/maintenance forwards flushUser and preserves OUTCOME_UNKNOWN", async () => {
    const flushOp = {
      operation_id: maintOpId,
      kind: "flush",
      status: "processing",
      source_id: null,
      blob_id: null,
      result: null,
      error: null,
      flush: {
        operation_id: maintOpId,
        status: "pending",
        blob_ids: [sourceId],
        attempts: 0,
        available_at: "2026-12-07T04:45:00Z",
        error: null,
        retryable: false,
      },
    };
    mockIdentity();
    transport.mockResolvedValueOnce(Response.json(flushOp, { status: 202 }));
    const res = await flushUser(
      new Request(`${origin}/api/memoia/user/${uid}/maintenance`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify(sampleMaintBody),
      }),
      uidParams
    );
    expect(res.status).toBe(202);
    expect((await res.json()).data).toEqual(flushOp);
    expect(String(transport.mock.calls[1][0])).toBe(`${endpoint}/api/users/${uid}/flush`);
    expect(JSON.parse(String(transport.mock.calls[1][1].body))).toEqual(sampleMaintBody);

    transport.mockReset();
    mockIdentity();
    transport.mockResolvedValueOnce(
      Response.json({ detail: { code: "internal_error", retryable: true } }, { status: 500 })
    );
    const unknown = await flushUser(
      new Request(`${origin}/api/memoia/user/${uid}/maintenance`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify(sampleMaintBody),
      }),
      uidParams
    );
    expect(unknown.status).toBe(502);
    expect((await unknown.json()).message).toBe("OUTCOME_UNKNOWN");
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("GET /api/memoia/usage/events validates query parameters and forwards them cleanly", async () => {
    const eventsData = {
      project_id: projectId,
      first_recorded_date: "2026-12-01",
      next_cursor: "next-1",
      events: [
        {
          id: "55555555-5555-4555-8555-555555555555",
          user_id: uid,
          occurred_at: "2026-12-07T04:45:00Z",
          kind: "fact_extraction",
          provider: "openai",
          model: "gpt-6.1-terra",
          service_tier: "flex",
          input_tokens: 100,
          output_tokens: 20,
          cached_tokens: 50,
          usage_valid: true,
        },
      ],
    };
    mockIdentity();
    transport.mockResolvedValueOnce(Response.json(eventsData));
    const res = await listUsageEvents(
      new Request(
        `${origin}/api/memoia/usage/events?date=2026-12-07&limit=25&user_id=${uid}&cursor=prev-0`,
        { headers: { "x-memoia-endpoint": endpoint, "x-memoia-project": projectId } }
      )
    );
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual(eventsData);
    const upstreamUrl = new URL(String(transport.mock.calls[1][0]));
    expect(upstreamUrl.pathname).toBe("/api/project/usage/events");
    expect(Object.fromEntries(upstreamUrl.searchParams)).toEqual({
      date: "2026-12-07",
      limit: "25",
      user_id: uid,
      cursor: "prev-0",
    });

    for (const qs of [
      "",
      "date=2026-12-07&unknown=1",
      "date=2026-12-07&date=2026-12-08",
      "date=2026-12-07&limit=abc",
      "date=2026-12-07&limit=1.5",
      "date=2026-12-07&limit=",
    ]) {
      transport.mockReset();
      const bad = await listUsageEvents(
        new Request(`${origin}/api/memoia/usage/events${qs ? `?${qs}` : ""}`, {
          headers: { "x-memoia-endpoint": endpoint, "x-memoia-project": projectId },
        })
      );
      expect(bad.status).toBe(400);
      expect(transport).not.toHaveBeenCalled();
    }

    for (const qs of [
      "date=2026-13-07",
      "date=2026-12-07&limit=101",
      "date=2026-12-07&user_id=not-a-uuid",
      "date=2026-12-07&cursor=",
    ]) {
      transport.mockReset();
      mockIdentity();
      const bad = await listUsageEvents(
        new Request(`${origin}/api/memoia/usage/events?${qs}`, {
          headers: { "x-memoia-endpoint": endpoint, "x-memoia-project": projectId },
        })
      );
      expect(bad.status).toBe(400);
      expect(transport).toHaveBeenCalledTimes(1);
    }
  });

  it("enforces rejectCrossOriginMutation (CSRF) on all POST routes before any SDK call", async () => {
    for (const badHeaders of [
      scopeHeaders({ origin: "https://evil.example" }),
      scopeHeaders({ origin: undefined }),
      scopeHeaders({ "sec-fetch-site": "cross-site" }),
    ]) {
      const results = await Promise.all([
        createUser(new Request(`${origin}/api/memoia/user`, { method: "POST", headers: badHeaders, body: "{}" })),
        importBlob(new Request(`${origin}/api/memoia/user/${uid}/blobs`, { method: "POST", headers: badHeaders, body: JSON.stringify(sampleImportBody) }), uidParams),
        flushBlob(new Request(`${origin}/api/memoia/user/${uid}/blobs/flush`, { method: "POST", headers: badHeaders, body: JSON.stringify(sampleFlushBody) }), uidParams),
        flushUser(new Request(`${origin}/api/memoia/user/${uid}/maintenance`, { method: "POST", headers: badHeaders, body: JSON.stringify(sampleMaintBody) }), uidParams),
        queryFacts(new Request(`${origin}/api/memoia/user/${uid}/facts/query`, { method: "POST", headers: badHeaders, body: "{}" }), uidParams),
      ]);
      for (const res of results) expect(res.status).toBe(403);
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("enforces x-memoia-endpoint and x-memoia-project headers on all 6 routes", async () => {
    const missing = scopeHeaders({ "x-memoia-project": undefined });
    const missingResponses = await Promise.all([
      createUser(new Request(`${origin}/api/memoia/user`, { method: "POST", headers: missing, body: "{}" })),
      importBlob(new Request(`${origin}/api/memoia/user/${uid}/blobs`, { method: "POST", headers: missing, body: JSON.stringify(sampleImportBody) }), uidParams),
      flushBlob(new Request(`${origin}/api/memoia/user/${uid}/blobs/flush`, { method: "POST", headers: missing, body: JSON.stringify(sampleFlushBody) }), uidParams),
      flushUser(new Request(`${origin}/api/memoia/user/${uid}/maintenance`, { method: "POST", headers: missing, body: JSON.stringify(sampleMaintBody) }), uidParams),
      queryFacts(new Request(`${origin}/api/memoia/user/${uid}/facts/query`, { method: "POST", headers: missing, body: "{}" }), uidParams),
      listUsageEvents(new Request(`${origin}/api/memoia/usage/events?date=2026-12-07`, { headers: { "x-memoia-endpoint": endpoint } })),
    ]);
    for (const res of missingResponses) expect(res.status).toBe(400);
    expect(transport).not.toHaveBeenCalled();

    transport.mockImplementation(async () => Response.json({ project_id: "other-project" }));
    const staleResponses = await Promise.all([
      createUser(new Request(`${origin}/api/memoia/user`, { method: "POST", headers: scopeHeaders(), body: "{}" })),
      importBlob(new Request(`${origin}/api/memoia/user/${uid}/blobs`, { method: "POST", headers: scopeHeaders(), body: JSON.stringify(sampleImportBody) }), uidParams),
      flushBlob(new Request(`${origin}/api/memoia/user/${uid}/blobs/flush`, { method: "POST", headers: scopeHeaders(), body: JSON.stringify(sampleFlushBody) }), uidParams),
      flushUser(new Request(`${origin}/api/memoia/user/${uid}/maintenance`, { method: "POST", headers: scopeHeaders(), body: JSON.stringify(sampleMaintBody) }), uidParams),
      queryFacts(new Request(`${origin}/api/memoia/user/${uid}/facts/query`, { method: "POST", headers: scopeHeaders(), body: "{}" }), uidParams),
      listUsageEvents(new Request(`${origin}/api/memoia/usage/events?date=2026-12-07`, { headers: { "x-memoia-endpoint": endpoint, "x-memoia-project": projectId } })),
    ]);
    for (const res of staleResponses) expect(res.status).toBe(409);
    expect(transport).toHaveBeenCalledTimes(6);
    expect(transport.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("preserves HTTP 403 and 503 error classifications instead of mapping them to 502", async () => {
    mockIdentity();
    transport.mockResolvedValueOnce(
      Response.json({ detail: { code: "insufficient_scope", retryable: false } }, { status: 403 })
    );
    const forbidden = await listUsageEvents(
      new Request(`${origin}/api/memoia/usage/events?date=2026-12-07`, {
        headers: { "x-memoia-endpoint": endpoint, "x-memoia-project": projectId },
      })
    );
    expect(forbidden.status).toBe(403);
    expect((await forbidden.json()).message).toBe("insufficient_scope");

    // Incomplete managed Access configuration fails closed with 503 MANAGED_PROJECT_UNAVAILABLE.
    vi.stubEnv("MEMOIA_PROJECT_KEY", "mka_incomplete");
    vi.mocked(getCloudflareContext).mockReturnValue({ env: {} } as never);
    const unavailable = await listUsageEvents(
      new Request(`${origin}/api/memoia/usage/events?date=2026-12-07`, {
        headers: { "x-memoia-endpoint": "worker", "x-memoia-project": projectId },
      })
    );
    expect(unavailable.status).toBe(503);
    expect((await unavailable.json()).message).toBe("MANAGED_PROJECT_UNAVAILABLE");
  });

  it("leaves /api/memobase/insert chain_receipt and unconfigured /api/chat 503 unchanged", async () => {
    const userCookieName =
      "MEMOBASE_INSPECTOR_USER_" +
      createHash("sha256").update(JSON.stringify([endpoint, projectId, ""])).digest("hex");
    cookieValues.set(userCookieName, uid);
    mockIdentity();
    const insertRes = await legacyInsert(
      new Request(`${origin}/api/memobase/insert`, {
        method: "POST",
        headers: scopeHeaders(),
        body: JSON.stringify({
          action: "append",
          session_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
          chain_receipt: "invalid",
          idempotency_key: "turn-1",
          messages: [{ role: "user", content: "hi", created_at: "2026-12-07T00:00:00Z" }],
        }),
      })
    );
    expect(insertRes.status).toBe(409);

    vi.stubEnv("OPENAI_API_KEY", "");
    vi.stubEnv("OPENAI_MODEL", "");
    const chatRes = await chatPost(
      new Request(`${origin}/api/chat`, {
        method: "POST",
        headers: { origin },
      })
    );
    expect(chatRes.status).toBe(503);
  });

  it("keeps legacy insert at 502 OUTCOME_UNKNOWN when the upstream write returns 503", async () => {
    const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const userCookieName =
      "MEMOBASE_INSPECTOR_USER_" +
      createHash("sha256").update(JSON.stringify([endpoint, projectId, ""])).digest("hex");
    cookieValues.set(userCookieName, uid);
    const receipt = signChain({ projectId, userId: uid, sessionId }, "response", "a".repeat(64),
      [{ role: "user", content: "hi" }], [], "fixture-key");
    mockIdentity();
    transport
      .mockResolvedValueOnce(Response.json({ detail: { code: "service_unavailable", retryable: true } }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ detail: { code: "not_found", retryable: false } }, { status: 404 }));
    const res = await legacyInsert(new Request(`${origin}/api/memobase/insert`, {
      method: "POST",
      headers: scopeHeaders(),
      body: JSON.stringify({
        action: "append",
        session_id: sessionId,
        chain_receipt: receipt,
        idempotency_key: "turn-1",
        messages: [{ role: "user", content: "hi", created_at: "2026-12-07T00:00:00Z" }],
      }),
    }));
    expect(res.status).toBe(502);
    expect((await res.json()).message).toBe("OUTCOME_UNKNOWN");
    expect(transport.mock.calls.map(([, init]) => init.method)).toEqual(["GET", "POST", "GET"]);
  });
});
