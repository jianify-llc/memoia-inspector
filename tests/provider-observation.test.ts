import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import OpenAI, { InternalServerError } from "openai";
import { MemoiaClient, MemoiaError } from "@jianify/memoia";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { cookies, headers } from "next/headers";
import { POST as insert } from "@/app/api/memobase/insert/route";
import { POST as importBlob } from "@/app/api/memoia/user/[uid]/blobs/route";
import { observePlaygroundRequest, playgroundClient } from "@/lib/openai";
import { playgroundStream } from "@/lib/playground-responses";
import { observeMemoiaClient, observeMemoiaTransport } from "@/lib/memoia-observation";
import { memoiaSdkTransport } from "@/lib/memoia-transport";
import { memoiaApiError } from "@/lib/memoia-api-response";
import { signChain } from "@/lib/playground-chain";
import { modelResponse } from "@/lib/playground-observation";
import { providerCall, withProviderInvocation } from "@/lib/provider-observation";
import { COOKIE_NAME, accessRemoteKeys, projectCredentials } from "@/utils/memoia/project-credentials";

const { cloudflare } = vi.hoisted(() => ({ cloudflare: vi.fn() }));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: cloudflare }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));

const canary = "PRIVATE_OBSERVATION_CANARY";
const model = "new-model/namespace:date";
const uid = "2a5789fe-15db-4b87-813e-a07cf90ee930";
let lines: string[];
const summaries = () => lines.map(line => JSON.parse(line)).filter(row => row.event === "provider.call.budget_exhausted");

beforeEach(() => {
  lines = [];
  vi.spyOn(console, "info").mockImplementation(line => { lines.push(String(line)); });
  vi.spyOn(console, "error").mockImplementation(line => { lines.push(String(line)); });
});

afterEach(() => {
  cloudflare.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const events = () => lines.map(line => JSON.parse(line)).filter(row => row.event === "provider.call");
function captureSpans() {
  const spans: Record<string, unknown>[] = [];
  cloudflare.mockReturnValue({ ctx: { tracing: { startActiveSpan: (_: string, work: (span: unknown) => unknown) =>
    work({ spanContext: () => ({}), setAttributes: (fields: Record<string, unknown>) => spans.push(fields), end() {} }) } } });
  return spans;
}

const begin = () => ({ message_id: "fixture-id", memoia_reference: canary });
const fixtureUsage = {
  input_tokens: 8, output_tokens: 3, total_tokens: 11,
  input_tokens_details: { cached_tokens: 0, "vendor:billable": 1, "vendor.message": 2, "vendor\\.tokens": 3,
    "vendor/tokens": 4, prompt: 5, token: 6, private_key: canary, continuation_token: canary },
  output_tokens_details: { reasoning_tokens: 1 }, new_provider_tokens: 0,
};

function modelFetch(send: typeof fetch) {
  return playgroundClient({ apiKey: `sk-${canary}`, baseURL: `https://fixture.invalid/v1?api-version=1&credential=${canary}`, fetch: send });
}

describe("Playground provider observation", () => {
  it.each([11, 99])("keeps vendor usage integers distinct from normalized reports for total %d", async total_tokens => {
    const usage = { input_tokens: 8, output_tokens: 3, total_tokens,
      input_tokens_details: { cached_tokens: 0, reported_cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 1 },
      vendor_details: 7, reported_input_tokens: 23, reported_usage: 42 };
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("retry", { status: 503, headers: { "retry-after-ms": "1" } }))
      .mockResolvedValueOnce(Response.json({ id: "resp_usage", model, status: "completed", output: [], usage }));
    const spans = captureSpans();
    const client = modelFetch(send);
    const result = await withProviderInvocation(() => observePlaygroundRequest(() => client.responses.create({ model, input: "fixture" })));
    const complete = total_tokens === 11;
    expect(result.usage).toEqual(usage);
    expect(send).toHaveBeenCalledTimes(2);
    expect(events()).toMatchObject([
      { attempt: 1, outcome: "http_error", http_status: 503 },
      { attempt: 2, outcome: "completed", http_status: 200, usage_complete: complete, usage: { input_tokens: complete ? 8 : null,
        vendor_details: 7, reported_input_tokens: 23, reported_usage: 42, input_tokens_details: { reported_cached_tokens: 5 } } },
    ]);
    expect(events().map(row => row.provider_call_id)).toEqual(spans.map(span => span.provider_call_id));
    expect(console.error).toHaveBeenCalledExactlyOnceWith(lines[0]);
    expect(console.info).toHaveBeenCalledExactlyOnceWith(lines[1]);
    expect(spans[1]).not.toHaveProperty("span_fields_omitted");
    expect(spans[1]).toMatchObject({ usage_complete: complete, "usage.vendor_details": 7,
      "usage.reported_input_tokens": 23, "usage.reported_usage": 42, "usage.input_tokens_details.reported_cached_tokens": 5 });
    if (complete) {
      expect(events()[1]).not.toHaveProperty("reported_usage");
    } else {
      expect(events()[1].reported_usage).toEqual({ input_tokens: 8, cached_tokens: 0 });
      expect(spans[1]).toMatchObject({ "reported_usage.input_tokens": 8, "reported_usage.cached_tokens": 0 });
    }
  });

  it("measures a successful model attempt, preserves extensions, and strips content and credentials", async () => {
    const output = [{ type: "message", status: "completed", content: [{ type: "output_text", text: canary }] },
      { type: "compaction", encrypted_content: canary }];
    const body = JSON.stringify({ model: `${model}:returned`, id: "resp_new", status: "completed", output, usage: fixtureUsage,
      service_tier: "new-tier", vendor_mode: "line\u0085break", instructions: canary, error_message: canary,
      upstream_headers: { Authorization: canary, Cookie: canary, "CF-Access-Client-Secret": canary } });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body, { headers: {
      "content-type": "application/json", "x-request-id": "req_abc", "cf-ray": "ray-xyz", "content-length": String(Buffer.byteLength(body)),
    } }));
    const attributes = vi.fn(), end = vi.fn();
    cloudflare.mockReturnValue({ ctx: { tracing: { startActiveSpan: (_: string, work: (span: unknown) => unknown) =>
      work({ spanContext: () => ({ traceId: "1".repeat(32), spanId: "2".repeat(16) }), setAttributes: attributes, end }) } } });
    const client = modelFetch(fetch);
    const request = { model, previous_response_id: "resp_previous", stream: false as const, store: false,
      prompt_cache_key: canary, reasoning: { effort: "low" as const, context: "all_turns" as const },
      prompt_cache_options: { mode: "implicit" as const, ttl: "30m" as const },
      input: [{ role: "user" as const, content: [{ type: "input_text" as const, text: canary,
        prompt_cache_breakpoint: { mode: "explicit" as const } }] }],
      tools: [{ type: "function" as const, name: "tool_fixture", description: canary, parameters: { title: canary }, strict: true }] };
    const result = await withProviderInvocation(() => observePlaygroundRequest(() => client.responses.create(request)));
    expect(result.id).toBe("resp_new");
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({ provider: "openai", http_status: 200, outcome: "completed", max_retries: 2, attempt: 1,
      timeout_ms: client.timeout, upstream_request_id: "req_abc", upstream_cf_ray: "ray-xyz", response_body_bytes: Buffer.byteLength(body),
      request_body_bytes: Buffer.byteLength(String(fetch.mock.calls[0][1]?.body)), response_id: "resp_new",
      has_response_id: true, has_prompt_cache_key: true, previous_response_id: "resp_previous", comparison_response_id: "resp_previous",
      request: { model, stream: false, store: false, reasoning: { context: "all_turns" }, tool_names: [], custom_tool_count: 1, strict_tool_count: 1,
        explicit_cache_breakpoint_count: 1 }, response: { model: `${model}:returned`, vendor_mode: "line break" },
      output_item_count: 2, usage_complete: true, usage: { new_provider_tokens: 0, input_tokens_details: { "vendor:billable": 1, "vendor.message": 2 } },
      trace_id: "1".repeat(32), span_id: "2".repeat(16) });
    expect(attributes).toHaveBeenCalledOnce();
    if (Object.hasOwn(attributes.mock.calls[0][0], "usage.input_tokens_details.vendor\\.message")) {
      expect(attributes.mock.calls[0][0]["usage.input_tokens_details.vendor\\.message"]).toBe(2);
    }
    expect(end).toHaveBeenCalledOnce();
    expect(lines.join()).not.toContain(canary);
    expect(JSON.stringify(attributes.mock.calls)).not.toContain(canary);
    expect(JSON.stringify(events()[0])).not.toContain("upstream.request_id");
  });

  it("records each retry and projects the SDK-parsed large/deep final 503 without re-parsing it", async () => {
    const deep = '['.repeat(6000) + '0' + ']'.repeat(6000);
    const body = `{"error":{"code":"new:gateway","type":"vendor.failure","message":"${canary}","detail":"${canary}"},"usage":${JSON.stringify(fixtureUsage)},"padding":"${"x".repeat(270_000)}","diagnostic":{"nested":${deep},"shallow":false}}`;
    const delayedBody = new ReadableStream<Uint8Array>({ async pull(controller) {
      await new Promise(resolve => setTimeout(resolve, 20));
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    } }, { highWaterMark: 0 });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("retriable", { status: 503, headers: { "retry-after-ms": "1" } }))
      .mockResolvedValueOnce(new Response(delayedBody, { status: 503, headers: { "x-request-id": "req_last" } }));
    const parse = vi.spyOn(JSON, "parse");
    const client = modelFetch(fetch);
    await expect(withProviderInvocation(() => observePlaygroundRequest(() => client.responses.create({ model, input: canary }, { maxRetries: 1, timeout: 10 }))))
      .rejects.toBeInstanceOf(InternalServerError);
    expect(parse.mock.calls.filter(([text]) => text === body)).toHaveLength(1);
    expect(events()).toHaveLength(2);
    expect(events()[0]).toMatchObject({ attempt: 1, max_retries: 1, http_status: 503, retry_after_ms: 1, response_body_bytes: null, outcome: "http_error" });
    expect(events()[1]).toMatchObject({ attempt: 2, http_status: 503, outcome: "http_error", upstream_request_id: "req_last",
      timeout_ms: 10, response_body_bytes: Buffer.byteLength(body), usage: { input_tokens: 8 }, response: { diagnostic: { count: 2 } },
      error: { code: "new:gateway", type: "vendor.failure", message: "Upstream HTTP 503" } });
    expect(lines.join()).not.toContain(canary);
  });

  it("keeps an upstream 200 for malformed JSON and matches the SDK's User-Agent with or without overrides", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response("{malformed", { headers: { "content-type": "application/json" } }));
    const options = { apiKey: "fixture", baseURL: "https://fixture.invalid/v1", fetch };
    for (const headers of [undefined, { "user-agent": "Custom/fixture" }]) {
      const native = new OpenAI(options);
      const observed = playgroundClient(options);
      await expect(native.responses.create({ model, input: "fixture" }, { headers })).rejects.toBeInstanceOf(SyntaxError);
      await expect(withProviderInvocation(() => observePlaygroundRequest(() => observed.responses.create({ model, input: "fixture" }, { headers }))))
        .rejects.toBeInstanceOf(SyntaxError);
      const calls = fetch.mock.calls.slice(-2);
      expect(new Headers(calls[1][1]?.headers).get("user-agent")).toBe(new Headers(calls[0][1]?.headers).get("user-agent"));
      expect(new Headers(calls[1][1]?.headers).get("user-agent")).toBe(headers?.["user-agent"] ?? "OpenAI/JS 7.32.0");
    }
    expect(events().at(-1)).toMatchObject({ http_status: 200, outcome: "invalid_response", response_body_bytes: 10, trace_id: null, span_id: null });
  });

  it("classifies a gateway's malformed JSON in the streaming Playground path", async () => {
    const body = `invalid-json-${canary}`;
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body, { headers: { "content-type": "application/json" } }));
    const client = modelFetch(fetch);
    const browser = withProviderInvocation(() => playgroundStream(signal => observePlaygroundRequest(() =>
      client.responses.create({ model, stream: true, input: canary }, { signal })), {}, begin()));
    await browser.text();
    expect(events()[0]).toMatchObject({ http_status: 200, outcome: "invalid_response", response_observed_bytes: Buffer.byteLength(body) });
    expect(lines.join()).not.toContain(canary);
  });

  it.each([false, true])("uses item.done over deltas and a terminal output over both (terminal=%s)", async terminal => {
    const encode = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
    const done = { type: "message", status: "completed", content: [{ type: "output_text", text: canary }] };
    const chunk = encode({ type: "response.output_text.delta", output_index: 0, delta: canary }) +
      encode({ type: "response.output_item.done", output_index: 0, item: done });
    const last = encode({ type: "response.completed", response: { id: "resp_completed", status: "completed", usage: fixtureUsage,
      output: [{ ...done, content: [{ type: "output_text", text: `🍀${canary}` }] }] } });
    let delivered = false;
    const stream = new ReadableStream<Uint8Array>({ pull(controller) {
      if (delivered) { controller.error(new Error(canary)); return; }
      delivered = true;
      controller.enqueue(new TextEncoder().encode(terminal ? chunk + last : chunk));
      if (terminal) controller.close();
    } }, { highWaterMark: 0 });
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    const client = modelFetch(fetch);
    const browser = withProviderInvocation(() => playgroundStream(signal => observePlaygroundRequest(() =>
      client.responses.create({ model, stream: true, input: canary }, { signal })), { "x-last-user-message": canary }, begin()));
    await browser.text();
    expect(events()[0]).toMatchObject({ http_status: 200, outcome: terminal ? "completed" : "stream_interrupted", output_item_count: 1,
      output_bytes: { message: Buffer.byteLength(canary) + (terminal ? 4 : 0), output_text: Buffer.byteLength(canary) + (terminal ? 4 : 0) },
      first_byte_ms: expect.any(Number), stream_end: terminal ? "eof" : "read_error",
      response_body_bytes: terminal ? Buffer.byteLength(chunk + last) : null, response_observed_bytes: Buffer.byteLength(terminal ? chunk + last : chunk) });
    expect(lines.join()).not.toContain(canary);
  });

  it("logs a stream exception after completion without changing the provider outcome", async () => {
    const spans = captureSpans();
    const event = { type: "response.completed", response: { id: "resp_done", status: "completed", output: [] } };
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(`data: ${JSON.stringify(event)}\n\n`,
      { headers: { "content-type": "text/event-stream" } }));
    const client = modelFetch(fetch);
    const browser = withProviderInvocation(() => playgroundStream(signal => observePlaygroundRequest(() =>
      client.responses.create({ model, stream: true, input: canary }, { signal })), {}, begin(), () => { throw new Error(canary); }));
    expect(await browser.text()).toContain("Internal Server Error");
    expect(fetch).toHaveBeenCalledOnce();
    expect(spans).toMatchObject([{ response_id: "resp_done", outcome: "completed" }]);
    expect(spans[0]).not.toHaveProperty("span_fields_omitted");
    expect(events()).toMatchObject([{ outcome: "completed", stream_error: true, provider_call_id: spans[0].provider_call_id }]);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(lines[0]);
    expect(console.info).not.toHaveBeenCalled();
    expect(JSON.stringify(spans) + lines.join()).not.toContain(canary);
  });

  it("keeps contradictory reported totals while marking normalized usage unknown", () => {
    expect(modelResponse({ usage: { input_tokens: 5, output_tokens: 3, total_tokens: 99,
      input_tokens_details: { cached_tokens: 1, "vendor:billable": 0 }, output_tokens_details: { reasoning_tokens: 1 } } }, 200))
      .toMatchObject({ usage_known: true, usage_complete: false, usage: { input_tokens: null, total_tokens: null, reported_total_tokens: 99,
        non_reasoning_output_tokens: null, non_reasoning_output_tokens_source: null,
        input_tokens_details: { cached_tokens: null, reported_cached_tokens: 1, "vendor:billable": 0 },
        output_tokens_details: { reasoning_tokens: null, reported_reasoning_tokens: 1 } } });
  });

  it.each([-1, "bad", 9007199254740992, 0.5, NaN, Infinity])("rejects a present malformed cache write count (%s)", cache_write_tokens => {
    const { usage_complete, usage } = modelResponse({ usage: { ...fixtureUsage,
      input_tokens_details: { ...fixtureUsage.input_tokens_details, cache_write_tokens } } }, 200);
    expect(usage_complete).toBe(false);
    expect(usage).toMatchObject({ input_tokens: null, output_tokens: null, total_tokens: null,
      reported_input_tokens: 8, reported_output_tokens: 3, reported_total_tokens: 11,
      input_tokens_details: { cached_tokens: null, reported_cached_tokens: 0, cache_write_tokens: null, "vendor/tokens": 4, prompt: 5, token: 6 },
      output_tokens_details: { reasoning_tokens: null, reported_reasoning_tokens: 1 } });
    expect(usage).not.toHaveProperty("input_tokens_details.reported_cache_write_tokens");
  });

  it.each(["input_tokens_details", "output_tokens_details"])("rejects an integer in the core %s container", key => {
    expect(modelResponse({ usage: { ...fixtureUsage, [key]: 7 } }, 200))
      .toMatchObject({ usage_complete: false, usage: { [key]: null, input_tokens: null, reported_input_tokens: 8 } });
  });

  it.each([999, 3, "bad"])("rejects a malformed or inconsistent explicit non-reasoning count (%s)", explicit => {
    const { usage_complete, usage } = modelResponse({ usage: { ...fixtureUsage, non_reasoning_output_tokens: explicit } }, 200);
    expect(usage_complete).toBe(false);
    expect(usage).toMatchObject({ non_reasoning_output_tokens: null, non_reasoning_output_tokens_source: null });
    if (typeof explicit === "number") expect(usage).toHaveProperty("reported_non_reasoning_output_tokens", explicit);
    else expect(usage).not.toHaveProperty("reported_non_reasoning_output_tokens");
  });

  it("keeps consistent cache and output breakdowns and treats optional null values as missing", () => {
    expect(modelResponse({ usage: { ...fixtureUsage, non_reasoning_output_tokens: null,
      input_tokens_details: { ...fixtureUsage.input_tokens_details, cache_write_tokens: null } } }, 200))
      .toMatchObject({ usage_complete: true, usage: { non_reasoning_output_tokens: 2, non_reasoning_output_tokens_source: "derived" } });
    const details = { ...fixtureUsage.input_tokens_details, cache_write_tokens: 4,
      cache_write_tokens_details: { ttl_30m_tokens: 1, ttl_12h_tokens: 3 } };
    expect(modelResponse({ usage: { ...fixtureUsage, input_tokens_details: details, non_reasoning_output_tokens: 2 } }, 200))
      .toMatchObject({ usage_complete: true, usage: { input_tokens_details: {
        cache_write_tokens: 4, cache_write_tokens_details: details.cache_write_tokens_details },
        non_reasoning_output_tokens: 2, non_reasoning_output_tokens_source: "reported" } });
    expect(modelResponse({ usage: { ...fixtureUsage, input_tokens_details: { ...details,
      cache_write_tokens_details: { ttl_30m_tokens: 1, ttl_12h_tokens: 2 } } } }, 200))
      .toMatchObject({ usage_complete: false, usage: { input_tokens_details: { cache_write_tokens: null, reported_cache_write_tokens: 4,
        cache_write_tokens_details: { ttl_30m_tokens: null, ttl_12h_tokens: null, reported_ttl_30m_tokens: 1, reported_ttl_12h_tokens: 2 } } } });
  });

  it("records browser cancellation before provider headers without fabricating a status", async () => {
    const spans = captureSpans();
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, options) => new Promise((_resolve, reject) => {
      markStarted();
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
    }));
    const client = modelFetch(fetch);
    const browser = withProviderInvocation(() => playgroundStream(signal => observePlaygroundRequest(() =>
      client.responses.create({ model, stream: true, input: canary }, { signal })), {}, begin()));
    await started;
    await browser.body!.cancel();
    await vi.waitFor(() => expect(events()).toMatchObject([{ outcome: "cancelled", http_status: null, response_body_bytes: null }]));
    expect(spans).toMatchObject([{ outcome: "cancelled", provider_call_id: events()[0].provider_call_id }]);
    expect(fetch).toHaveBeenCalledOnce();
  });
});

describe("Memoia and Access observation", () => {
  it.each(["playground append", "sample import"])("strips caller identifiers from %s telemetry", async route => {
    const endpoint = "https://fixture.invalid";
    const origin = "https://inspector.fixture.invalid";
    const projectId = "fixture-project";
    const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const operationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const signingKey = "fixture-signing-key";
    const append = route === "playground append";
    const sourceId = append ? `playground:${sessionId}` : "External account SAMPLE_SOURCE_CANARY";
    const idempotencyKey = "FIXTURE_IDEMPOTENCY_CANARY";
    const messageId = append ? `${idempotencyKey}:0` : "FIXTURE_SAMPLE_MESSAGE_CANARY";
    const occurredAt = "2026-12-07T00:00:00Z";
    const receipt = { operation_id: operationId, kind: "append", status: "staged",
      source_id: sourceId, blob_id: sourceId, result: null, error: null };
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ project_id: projectId }))
      .mockResolvedValueOnce(Response.json(receipt, { status: 202 }));
    vi.stubGlobal("fetch", send);
    vi.stubEnv("INSPECTOR_ENABLE_SAMPLE_IMPORT", "true");
    const userCookie = `MEMOBASE_INSPECTOR_USER_${createHash("sha256").update(JSON.stringify([endpoint, projectId, ""])).digest("hex")}`;
    const cookieValues: Record<string, string> = { [COOKIE_NAME]: `${endpoint}|${signingKey}`, [userCookie]: uid };
    vi.mocked(cookies).mockResolvedValue({ get: (name: string) => ({ value: cookieValues[name] }) } as never);
    const setAttributes = vi.fn();
    cloudflare.mockReturnValue({ ctx: { tracing: { startActiveSpan: (_: string, work: (span: unknown) => unknown) =>
      work({ spanContext: () => ({}), setAttributes, end() {} }) } } });
    const message = { role: "user" as const, content: "fixture" };
    const body = append ? { action: "append", session_id: sessionId, idempotency_key: idempotencyKey,
      chain_receipt: signChain({ projectId, userId: uid, sessionId }, "response", "a".repeat(64), [message], [], signingKey),
      messages: [{ ...message, created_at: occurredAt }] } : { source_id: sourceId, idempotency_key: idempotencyKey,
      messages: [{ ...message, message_id: messageId, occurred_at: occurredAt }] };
    const request = new Request(`${origin}${append ? "/api/memobase/insert" : `/api/memoia/user/${uid}/blobs`}`, {
      method: "POST", headers: { origin, "content-type": "application/json", "x-memoia-endpoint": endpoint, "x-memoia-project": projectId },
      body: JSON.stringify(body),
    });
    const response = append ? await insert(request) : await importBlob(request, { params: Promise.resolve({ uid }) });
    expect(response.status).toBe(202);
    expect((await response.json()).data).toEqual(receipt);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toBe(`${endpoint}/api/users/${uid}/blobs`);
    expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toMatchObject({ source_id: sourceId,
      idempotency_key: append ? `playground:append:${idempotencyKey}` : idempotencyKey,
      messages: [{ message_id: messageId, occurred_at: occurredAt }] });
    expect(events()).toEqual([]);
    expect(setAttributes).toHaveBeenCalledTimes(2);
    expect(setAttributes.mock.calls[0][0]).toMatchObject({ operation: "project.identity", outcome: "completed" });
    expect(setAttributes.mock.calls[1][0]).toMatchObject({ operation: "blob.import", http_status: 202, outcome: "accepted",
      "request.has_source_id": true, "request.has_idempotency_key": true,
      "request.messages.0.has_message_id": true, "response.operation_id": operationId,
      "response.has_source_id": true, "response.has_blob_id": true, operation_status: "staged" });
    for (const label of [sourceId, idempotencyKey, messageId]) {
      expect(lines.join()).not.toContain(label);
      expect(JSON.stringify(setAttributes.mock.calls)).not.toContain(label);
    }
  });

  it.each(["Worker", "Node"])("keeps validated Memoia usage and memory metadata without content in %s", async runtime => {
    const created_at = "2026-12-07T00:00:00Z";
    const row = { id: uid, user_id: uid, occurred_at: created_at, kind: "agent_loop", provider: "openai",
      model: "new:gateway-small", service_tier: "priority", input_tokens: 5, output_tokens: 3,
      cached_tokens: 2, cache_write_tokens: 1, cache_write_30m_tokens: 0, cache_write_12h_tokens: 1, usage_valid: true };
    const topic = "travel.preferences", sub_topic = "quiet mornings";
    const profile = { id: uid, topic, sub_topic, content: canary, source_ids: ["source-1"], created_at, updated_at: created_at };
    const sourceMessageId = "external private source observation";
    const timeMessageId = "external private time evidence";
    const evidence = { fact_id: uid, blob_id: uid, content: canary, subject: canary, reporter: canary,
      certainty: "asserted", revision: 3, support_groups: [["message-1"]],
      source_messages: [{ message_id: sourceMessageId, recorded_at: created_at }],
      fact_time: { start: null, end: null, precision: "unknown", evidence: [{ message_id: timeMessageId, expression: canary }] } };
    const fact = { id: uid, content: canary, source_id: "source-1", blob_id: uid, score: 0.7, occurred_at: created_at, evidence };
    const event = { id: uid, created_at, updated_at: created_at,
      event_data: { title: canary, summary: canary, event_time: canary, blob_id: uid, evidence: [evidence] } };
    const source = { source_id: "source-1", legacy: false, created_at, message_ids: ["message-1"], deleted_message_ids: [],
      blobs: [], evidence: [evidence], next_message_offset: null, next_blob_offset: null, next_evidence_offset: null };
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ project_id: "test", events: [{ ...row, usage_tag: "private_usage" }], next_cursor: canary, first_recorded_date: "2026-12-07" }))
      .mockResolvedValueOnce(Response.json({ profiles: [{ ...profile, fact_ids: [uid], score: 0 }] }))
      .mockResolvedValueOnce(Response.json({ facts: [fact] }))
      .mockResolvedValueOnce(Response.json(event))
      .mockResolvedValueOnce(Response.json(source))
      .mockResolvedValueOnce(Response.json({ usages: [{ date: "2026-12-07", usage_complete: true, total_insert: 0,
        total_success_insert: 0, total_input_token: 5, total_output_token: 3,
        provider_details: { "vendor/tokens": 8, prompt: 5, token: 3, text: canary }, extra_text: canary }] }))
      .mockResolvedValueOnce(Response.json({ context: canary, entries: [canary] }))
      .mockResolvedValueOnce(Response.json({ id: uid, created_at, private_user_field: canary }));
    const client = observeMemoiaClient(new MemoiaClient({ baseUrl: "https://fixture.invalid", apiKey: canary,
      fetch: observeMemoiaTransport("http", send) }));
    const spans = runtime === "Worker" ? captureSpans() : undefined;
    await withProviderInvocation(async () => {
      await client.listUsageEvents({ date: "2026-12-07", cursor: canary });
      await client.queryProfiles(uid, { topic, sub_topic, query: canary });
      await expect(client.queryFacts(uid, { query: canary })).resolves.toEqual({ facts: [fact] });
      await client.getEvent(uid, uid);
      await client.getSource(uid, "source-1");
      await client.getUsage();
      await client.getContext(uid, { query: canary });
      await client.getUser(uid);
    });
    for (const label of [canary, sourceMessageId, timeMessageId, "private_usage"]) {
      expect(JSON.stringify(spans ?? lines)).not.toContain(label);
    }
    if (spans) {
      expect(events()).toEqual([]);
      expect(spans).toHaveLength(8);
      expect(spans[0]).toMatchObject({ "response.usage.0.has_usage_tag": true, "response.usage.0.model": row.model,
        "response.usage.0.service_tier": row.service_tier, "response.usage.0.occurred_at": row.occurred_at });
      expect(spans[4]).toMatchObject({ operation: "source.get", route_template: "/api/users/:uid/sources/detail/by-id" });
      expect(spans[2]).toMatchObject({ "response.facts.0.evidence.source_messages.0.has_message_id": true,
        "response.facts.0.evidence.fact_time.evidence.0.has_message_id": true });
      return;
    }
    expect(events()).toHaveLength(8);
    expect(events()[0]).toMatchObject({ operation: "usage.list_events", request: { has_cursor: true },
      response: { has_next_cursor: true, usage_row_count: 1, usage: { 0: { ...row, has_usage_tag: true } } } });
    expect(events()[1]).toMatchObject({ request: { topic, sub_topic, has_query: true },
      response: { profiles_count: 1, profiles: { 0: { id: uid, topic, sub_topic, score: 0, source_ids_count: 1, fact_ids_count: 1 } } } });
    expect(events()[2]).toMatchObject({ response: { facts: { 0: { score: 0.7,
      evidence: { revision: 3, certainty: "asserted", support_groups_count: 1,
        source_messages: { 0: { has_message_id: true } }, fact_time: { evidence: { 0: { has_message_id: true } } } } } } } });
    expect(events()[3]).toMatchObject({ response: { created_at, event_data: { evidence_count: 1, has_blob_id: true } } });
    expect(events()[4]).toMatchObject({ response: { legacy: false, message_ids_count: 1, deleted_message_ids_count: 0, next_blob_offset: null } });
    expect(events()[5]).toMatchObject({ response: { usage_row_count: 1, usage: { 0: { usage_complete: true,
      provider_details: { "vendor/tokens": 8, prompt: 5, token: 3 } } } } });
    expect(events()[6]).toMatchObject({ request: { has_query: true }, response: { entries_count: 1 } });
    expect(events()[7]).toMatchObject({ response: { id: uid, created_at } });
  });

  it("keeps an accepted operation's execution failure separate from acceptance", async () => {
    const spans = captureSpans();
    const payload = { operation_id: uid, source_id: "source-1", blob_id: uid, kind: "import", status: "failed", result: null,
      error: { code: "execution_failed", retryable: true } };
    const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json(payload));
    const client = observeMemoiaClient(new MemoiaClient({ baseUrl: "https://fixture.invalid", apiKey: canary,
      fetch: observeMemoiaTransport("http", send) }));
    await expect(withProviderInvocation(() => client.getOperation(uid, uid))).resolves.toEqual(payload);
    expect(spans).toMatchObject([{ outcome: "business_error" }]);
    expect(events()[0]).toMatchObject({ provider_call_id: spans[0].provider_call_id, http_status: 200, outcome: "business_error", provider_accepted: true,
      operation_status: "failed", operation_type: "import", retryable: true, error: { code: "execution_failed" },
      response: { operation_id: uid, has_source_id: true, has_blob_id: true, kind: "import", status: "failed", result: null,
        error: { code: "execution_failed", retryable: true } } });
  });

  it.each([
    { status: 503, readFailure: "timeout", write: false, outcome: "http_error", bodyError: "timeout" },
    { status: 503, readFailure: "read_error", write: false, outcome: "http_error", bodyError: "read_error" },
    { status: 200, readFailure: "timeout", write: false, outcome: "timeout", bodyError: "timeout" },
    { status: 200, readFailure: "cancelled", write: false, outcome: "cancelled", bodyError: "cancelled" },
    { status: 200, readFailure: "invalid_json", write: false, outcome: "invalid_response", bodyError: "invalid_json" },
    { status: 200, readFailure: "empty_body", write: false, outcome: "invalid_response", bodyError: "invalid_json" },
    { status: 200, readFailure: "timeout", write: true, outcome: "unknown", bodyError: "timeout" },
    { status: 200, readFailure: "cancelled", write: true, outcome: "unknown", bodyError: "cancelled" },
    { status: 200, readFailure: "invalid_json", write: true, outcome: "unknown", bodyError: "invalid_json" },
  ])("preserves the SDK error after HTTP $status headers ($readFailure, write=$write)", async ({ status, readFailure, write, outcome, bodyError }) => {
    const cancellation = new AbortController();
    const send = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
      if (readFailure === "empty_body") return new Response(null, { status });
      if (readFailure === "invalid_json") return new Response(`{${canary}`, { status });
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new Error(canary)), { once: true });
        },
        pull(controller) {
          if (readFailure === "read_error") controller.error(new Error(canary));
          if (readFailure === "cancelled") cancellation.abort();
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status });
    });
    const native = new MemoiaClient({ baseUrl: "https://fixture.invalid", apiKey: canary, maxAttempts: 2,
      readTimeoutMs: 30, writeTimeoutMs: 30, fetch: observeMemoiaTransport("http", send) });
    const runtime = native as unknown as { request: (...args: unknown[]) => Promise<unknown> };
    const request = runtime.request;
    let originalError: unknown;
    vi.spyOn(runtime, "request").mockImplementation(async (...args) => {
      try { return await request.apply(runtime, args); }
      catch (error) { originalError = error; throw error; }
    });
    const client = observeMemoiaClient(native);
    const options = { signal: cancellation.signal };
    const thrown = await withProviderInvocation(() => (write
      ? client.updateConfig({ profile_config: canary }, options)
      : client.getProjectIdentity(options))).catch(error => error);
    expect(thrown).toBeInstanceOf(MemoiaError);
    expect(thrown).toBe(originalError);
    memoiaApiError(thrown);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(lines[0]);
    expect(console.info).not.toHaveBeenCalled();
    expect(thrown).toMatchObject({ status, code: "INVALID_RESPONSE", outcome: write ? "unknown" : "rejected", retryable: false });
    expect(send).toHaveBeenCalledOnce();
    expect(events()[0]).toMatchObject({ http_status: status, outcome, error_phase: "response_body",
      response_body_error: bodyError, sdk_outcome: write ? "unknown" : "rejected" });
    expect(lines.join()).not.toContain(canary);
  });

  it.each(["Worker", "Node"])("logs only batch counts and usage tag presence in %s", async runtime => {
    const key = "private_group";
    const usage_tag = "private_usage";
    const operation = { operation_id: uid, source_id: null, blob_id: null, kind: "flush", status: "processing", result: null, error: null };
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: [{ key, profiles: [] }] }))
      .mockResolvedValueOnce(Response.json({ ...operation, flush: { operation_id: uid, status: "pending", blob_ids: [],
        available_at: null, attempts: 0, error: null, retryable: false } }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ ...operation, source_id: canary, blob_id: canary, kind: "fact_flush" }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ detail: { code: "missing" } }, { status: 404 }));
    const client = observeMemoiaClient(new MemoiaClient({ baseUrl: "https://fixture.invalid", apiKey: canary,
      fetch: observeMemoiaTransport("http", send) }));
    const spans = runtime === "Worker" ? captureSpans() : undefined;
    await withProviderInvocation(async () => {
      await client.queryProfilesBatch(uid, { queries: [{ key, topics: [canary] }] });
      await client.flushUser(uid, { idempotency_key: canary, usage_tag });
      await client.flushBlob(uid, canary, { idempotency_key: canary, append_operation_ids: [uid], usage_tag });
      await expect(client.getBlob(uid, canary)).rejects.toMatchObject({ status: 404 });
    });
    const calls = spans ?? events();
    expect(calls.map(call => call.operation)).toEqual(["profile.query_batch", "maintenance.flush", "blob.flush", "blob.get"]);
    expect(calls[0]).toMatchObject(spans ? { "request.queries_count": 1, "response.results_count": 1 }
      : { request: { queries_count: 1 }, response: { results_count: 1 } });
    for (const call of calls.slice(1, 3)) expect(call).toMatchObject(spans ? { "request.has_usage_tag": true } : { request: { has_usage_tag: true } });
    for (const marker of [canary, key, usage_tag]) expect(JSON.stringify({ spans, lines })).not.toContain(marker);
  });

  it("locks the 0.13.0 runtime request signature and matches the native error and retry mapping", async () => {
    const baseUrl = "https://fixture.invalid", apiKey = canary;
    const conflict = () => Response.json({ detail: { code: "lease_lost", retryable: true, message: canary } }, { status: 409 });
    const rejected = () => Response.json({ detail: { code: "bad code!", retryable: true, message: canary } }, { status: 400 });
    const native = new MemoiaClient({ baseUrl, apiKey, maxAttempts: 1, fetch: vi.fn()
      .mockImplementationOnce(async () => conflict()).mockImplementationOnce(async () => rejected()) });
    const input = { query: "fixture", limit: 2 };
    const options = { deadline: Date.now() + 10_000 };
    const nativeErrors = [];
    for (let i = 0; i < 2; i++) nativeErrors.push(await native.queryFacts(uid, input, options).catch(error => error));
    expect(nativeErrors).toMatchObject([
      { code: "lease_lost", status: 409, retryable: true, outcome: "rejected" },
      { code: "HTTP_ERROR", status: 400, retryable: false, outcome: "rejected" },
    ]);
    const send = vi.fn<typeof fetch>().mockImplementationOnce(async () => conflict()).mockImplementationOnce(async () => rejected())
      .mockResolvedValueOnce(Response.json({ id: uid }, { status: 201 }));
    const observed = new MemoiaClient({ baseUrl, apiKey, maxAttempts: 2, fetch: observeMemoiaTransport("http", send) });
    const runtime = observed as unknown as { request: (...args: unknown[]) => Promise<unknown> };
    expect(runtime.request).toBeTypeOf("function");
    expect(runtime.request.length).toBe(3); // The first defaulted runtime parameter is options.
    const request = vi.spyOn(runtime, "request");
    const client = observeMemoiaClient(observed);
    await expect(withProviderInvocation(() => client.queryFacts(uid, input, options))).rejects.toMatchObject({
      code: nativeErrors[1].code, status: nativeErrors[1].status, retryable: nativeErrors[1].retryable, outcome: nativeErrors[1].outcome,
    });
    await expect(withProviderInvocation(() => client.createUser({}, options))).resolves.toEqual({ id: uid });
    expect(request).toHaveBeenNthCalledWith(1, "POST", `/api/users/${uid}/facts/query`, expect.any(Function), options, input, undefined, true);
    expect(request).toHaveBeenNthCalledWith(2, "POST", "/api/users", expect.any(Function), options, {}, 201, false);
    expect(send).toHaveBeenCalledTimes(3);
    expect(events().slice(0, 2)).toEqual(nativeErrors.map((error, index) => expect.objectContaining({
      attempt: index + 1, max_attempts: 2, http_status: error.status, retryable: error.retryable,
      outcome: "http_error", error: expect.objectContaining({ code: error.code }),
    })));
    expect(lines.join()).not.toContain(canary);
  });

  it.each(["service_binding", "http", "access_http"] as const)("observes %s through the pinned SDK", async transport => {
    const body = JSON.stringify({ users: [], count: 0 });
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(body, { headers: { "x-request-id": "req_users" } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ detail: { code: "missing", message: canary } }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ detail: { code: "error_503", retryable: true, message: canary } }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ project_id: "test" }));
    vi.stubGlobal("fetch", send);
    const origin = "https://fixture.invalid";
    const access = { clientId: canary, clientSecret: canary };
    const options = { apiKey: canary, maxAttempts: 2, readTimeoutMs: 10_000 };
    const client = observeMemoiaClient(new MemoiaClient(transport === "service_binding"
      ? { ...options, binding: { fetch: observeMemoiaTransport(transport, send) } }
      : { ...options, baseUrl: origin, fetch: memoiaSdkTransport(origin, { managed: true, defaultUrl: origin,
        binding: undefined, access: transport === "access_http" ? access : undefined }) }));
    const spans = captureSpans();
    await withProviderInvocation(async () => {
      await expect(client.listUsers({ limit: 1, offset: 0, order_by: "event_count", order_desc: false, search: canary })).resolves.toEqual({ users: [], count: 0 });
      await expect(client.deleteProfile(uid, canary)).resolves.toBeUndefined();
      await expect(client.getOperationByKey(uid, canary)).rejects.toMatchObject({ status: 404, code: "missing" });
      await expect(client.getProjectIdentity()).resolves.toEqual({ project_id: "test" });
    });
    expect(spans).toHaveLength(5);
    expect(spans[0]).toMatchObject({ transport, operation: "user.list", route_template: "/api/users", http_status: 200,
      response_body_bytes: Buffer.byteLength(body), "request.limit": 1, "request.offset": 0, "request.order_by": "event_count",
      "request.has_search": true, "request.order_desc": false, has_access_auth: transport === "access_http",
      "response.users_count": 0, "response.count": 0 });
    expect(spans[2]).toMatchObject({ operation: "operation.get_by_key", route_template: "/api/users/:uid/operations/by-key" });
    expect(spans[1]).toMatchObject({ transport, operation: "profile.delete", route_template: "/api/users/:uid/profiles/:profile_id", http_status: 204, response_body_bytes: 0 });
    expect(events()).toMatchObject([
      { transport, operation: "operation.get_by_key", http_status: 404, error: { code: "missing", message: "Upstream HTTP 404" } },
      { transport, operation: "project.identity", http_status: 503, attempt: 1, retryable: true },
      { transport, operation: "project.identity", http_status: 200, attempt: 2, outcome: "completed" },
    ]);
    expect(events().map(event => event.provider_call_id)).toEqual(spans.slice(2).map(span => span.provider_call_id));
    expect(vi.mocked(console.error).mock.calls).toEqual([[lines[0]], [lines[1]]]);
    expect(console.info).toHaveBeenCalledExactlyOnceWith(lines[2]);
    expect(JSON.stringify(spans)).not.toContain(canary);
    expect(JSON.stringify(spans)).not.toContain(uid);
    expect(send.mock.calls.every(([, init]) => init?.redirect === "manual")).toBe(true);
    expect(lines.join()).not.toContain(canary);
    expect(lines.join()).not.toContain(uid);
  });

  it("logs privileged changes, erasure, evidence edits and explicit retries without credentials or caller IDs", async () => {
    const spans = captureSpans();
    const project = { project_id: "test", status: "active", created_at: "2026-12-07T00:00:00Z" };
    const key = { key_id: uid, name: canary, scopes: ["read"], token: canary, expires_at: null, revoked_at: null, created_at: project.created_at };
    const receipt = { operation_id: uid, status: "processing", source_id: canary, blob_id: canary, error: null, result: null };
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(project, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ ...project, status: "suspended" }))
      .mockResolvedValueOnce(Response.json(key, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ ...receipt, kind: "retract" }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ ...receipt, kind: "correct" }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ ...receipt, kind: "correct" }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ ...receipt, kind: "fact_flush" }, { status: 202 }))
      .mockResolvedValueOnce(Response.json({ user_id: uid, forgotten: true }));
    const client = observeMemoiaClient(new MemoiaClient({ baseUrl: "https://fixture.invalid", apiKey: canary,
      fetch: observeMemoiaTransport("http", send) }));
    await withProviderInvocation(async () => {
      await client.createProject({ project_id: "test" });
      await client.updateProject("test", { status: "suspended" });
      expect(await client.createKey("test", { name: canary, scopes: ["read"] })).toEqual(key);
      await client.revokeKey("test", uid);
      await client.updateConfig({ profile_config: canary });
      await client.deleteMessages(uid, canary, { idempotency_key: canary, message_ids: [canary] });
      const correction = { idempotency_key: canary, reason: canary, expected_revision: 1 };
      await client.updateFact(uid, uid, { ...correction, content: canary, subject: canary, reporter: canary,
        certainty: "asserted", support_groups: [[canary]], fact_time: null });
      await client.deleteFact(uid, uid, correction);
      await client.retryOperation(uid, uid);
      await client.forgetUser(uid);
    });
    expect(send).toHaveBeenCalledTimes(10);
    expect(console.info).toHaveBeenCalledTimes(10);
    expect(console.error).not.toHaveBeenCalled();
    expect(events().map(row => row.operation)).toEqual(["project.create", "project.update", "key.create", "key.revoke",
      "config.update", "source.delete_messages", "fact.update", "fact.delete", "operation.retry", "user.forget"]);
    expect(events().map(row => row.provider_call_id)).toEqual(spans.map(span => span.provider_call_id));
    const deletionUrl = new URL(String(send.mock.calls[5][0]));
    expect(deletionUrl.pathname).toBe(`/api/users/${uid}/sources/messages/by-id`);
    expect([...deletionUrl.searchParams]).toEqual([["source_id", canary]]);
    expect(send.mock.calls[5][1]?.method).toBe("DELETE");
    expect(JSON.parse(String(send.mock.calls[5][1]?.body))).toEqual({ idempotency_key: canary, message_ids: [canary] });
    expect(events()[5]).toMatchObject({ route_template: "/api/users/:uid/sources/messages/by-id", outcome: "accepted", request: { has_idempotency_key: true, message_ids_count: 1 },
      response: { has_source_id: true, has_blob_id: true } });
    expect(events()[8]).toMatchObject({ outcome: "accepted", attempt: 1, max_attempts: 1 });
    expect(JSON.stringify(spans) + lines.join()).not.toContain(canary);
  });

  it("preserves unknown write timeouts and does not replay Fact content", async () => {
    const send = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    const client = observeMemoiaClient(new MemoiaClient({ baseUrl: "https://fixture.invalid", apiKey: canary,
      maxAttempts: 2, writeTimeoutMs: 10, fetch: observeMemoiaTransport("http", send) }));
    const deadline = Date.now() + 2000;
    await expect(withProviderInvocation(() => client.deleteFact(uid, canary, { reason: canary, idempotency_key: canary, expected_revision: 1 }, { deadline })))
      .rejects.toBeInstanceOf(MemoiaError);
    expect(send).toHaveBeenCalledOnce();
    expect(events()[0]).toMatchObject({ route_template: "/api/users/:uid/facts/:fact_id", http_status: null, outcome: "unknown", max_attempts: 1,
      deadline_ms: deadline, timeout_ms: 10, request: { has_idempotency_key: true, expected_revision: 1 }, error: { code: "TRANSPORT_ERROR" }, retryable: false });
    expect(lines.join()).not.toContain(canary);
  });

  it("observes JOSE's actual fetch and keeps cache use, key material and issuer host out of provider logs", async () => {
    const body = JSON.stringify({ keys: [{ alg: "RS256", kty: "RSA", n: canary, e: canary, kid: canary }] });
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
    vi.stubGlobal("fetch", send);
    const spans = captureSpans();
    const keys = accessRemoteKeys("https://fixture.cloudflareaccess.com");
    await withProviderInvocation(() => keys.reload());
    expect(keys.fresh).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    expect(events()).toEqual([]);
    expect(spans).toMatchObject([{ provider: "cloudflare_access", operation: "jwks.fetch", route_template: "/cdn-cgi/access/certs",
      timeout_ms: 5000, http_status: 200, outcome: "completed", jwk_count: 1, algorithms: '["RS256"]', response_body_bytes: Buffer.byteLength(body) }]);
    expect(JSON.stringify(spans)).not.toContain(canary);
    expect(JSON.stringify(spans)).not.toContain("fixture.cloudflareaccess.com");
    send.mockResolvedValueOnce(new Response(canary, { status: 503 }));
    await expect(withProviderInvocation(() => keys.reload())).rejects.toThrow();
    expect(events()).toMatchObject([{ operation: "jwks.fetch", http_status: 503, outcome: "http_error", provider_call_id: spans[1].provider_call_id }]);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(lines[0]);
    expect(console.info).not.toHaveBeenCalled();
    expect(lines.join()).not.toContain(canary);
  });

  it("records assertion verification separately even when JOSE reuses cached keys", async () => {
    const issuer = "https://observation-fixture.cloudflareaccess.com";
    const email = `operator-${canary}@fixture.invalid`;
    const audience = "observation-test";
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ keys: [{ ...jwk, alg: "RS256", kid: "key" }] }));
    vi.stubGlobal("fetch", send);
    vi.stubEnv("INSPECTOR_ACCESS_ISSUER", issuer);
    vi.stubEnv("INSPECTOR_ACCESS_AUDIENCE", audience);
    vi.stubEnv("INSPECTOR_ACCESS_OPERATOR_EMAIL", email);
    vi.stubEnv("MEMOIA_PROJECT_KEY", `mka_${canary}`);
    const connection = { managed: true, binding: { fetch: vi.fn() }, defaultUrl: undefined, access: undefined };
    const sign = (email: string) => new SignJWT({ email, type: "app", private_claim: canary })
      .setProtectedHeader({ alg: "RS256", kid: "key" }).setIssuer(issuer).setAudience(audience).setSubject(canary)
      .setExpirationTime("5m").sign(privateKey);
    const valid = await sign(email);
    vi.mocked(headers).mockResolvedValue(new Headers({ "cf-access-jwt-assertion": valid }));
    await expect(withProviderInvocation(() => projectCredentials(undefined, connection))).resolves.toMatchObject({ endpoint: "worker" });
    const invalid = await sign("another@fixture.invalid");
    vi.mocked(headers).mockResolvedValue(new Headers({ "cf-access-jwt-assertion": invalid }));
    const denied = await withProviderInvocation(() => projectCredentials(undefined, connection)).catch(error => error);
    expect(denied).toMatchObject({ code: "ACCESS_REQUIRED" });
    expect(memoiaApiError(denied).status).toBe(401);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(lines[2]);
    expect(send).toHaveBeenCalledOnce();
    expect(events()).toHaveLength(1);
    const checks = lines.map(line => JSON.parse(line)).filter(row => row.event === "cloudflare_access.verify");
    expect(checks.map(row => row.outcome)).toEqual(["verified", "rejected"]);
    for (const value of [valid, invalid, email, canary, jwk.n]) expect(lines.join()).not.toContain(value);
  });
});

describe("provider observation budgets and isolation", () => {
  it("logs only actual overflow at 64 attributes and 8192 UTF-8 bytes", async () => {
    const spans = captureSpans();
    const metrics = (count: number, value: unknown) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`m${i}`, value]));
    const wide = { ...metrics(31, "测".repeat(82)), tail: "" };
    const envelope = { provider_call_id: uid, outcome: "completed", duration_ms: 1 };
    wide.tail = "x".repeat(8192 - Buffer.byteLength(JSON.stringify({ ...envelope, ...wide })));
    const overflow = { ...wide, tail: wide.tail + "x" };
    const extra = metrics(62, 0);
    await withProviderInvocation(async () => {
      for (const fields of [metrics(61, 0), extra, wide, overflow]) {
        const call = providerCall("test", fields);
        await call.run(async () => 1);
        call.finish("completed", { durationMs: 1 });
      }
    });
    expect(spans).toHaveLength(4);
    expect(Object.keys(spans[0])).toHaveLength(64);
    expect(spans[0]).not.toHaveProperty("span_fields_omitted");
    expect(Buffer.byteLength(JSON.stringify(spans[2]))).toBe(8192);
    expect(spans[2]).not.toHaveProperty("span_fields_omitted");
    for (const span of [spans[1], spans[3]]) {
      expect(span.span_fields_omitted).toBe(true);
      expect(Object.keys(span).length).toBeLessThanOrEqual(64);
      expect(Buffer.byteLength(JSON.stringify(span))).toBeLessThanOrEqual(8192);
    }
    expect(events()).toMatchObject([
      { ...extra, provider_call_id: spans[1].provider_call_id },
      { ...overflow, provider_call_id: spans[3].provider_call_id },
    ]);
  });

  it("emits a single full snapshot when failure, retry and a long attribute overlap", async () => {
    const spans = captureSpans();
    const request = { flags: ["测".repeat(85)] };
    await withProviderInvocation(async () => {
      const call = providerCall("test", { attempt: 2, request });
      await call.run(async () => 1);
      call.finish("http_error");
      call.finish("http_error");
    });
    expect(spans).toMatchObject([{ attempt: 2, outcome: "http_error", span_fields_omitted: true }]);
    expect(events()).toMatchObject([{ request, attempt: 2, outcome: "http_error", provider_call_id: spans[0].provider_call_id }]);
    expect(console.error).toHaveBeenCalledExactlyOnceWith(lines[0]);
    expect(console.info).not.toHaveBeenCalled();
  });

  it("splits INFO events, preserves safe integer keys, and caps and escapes Span attributes", async () => {
    const usage = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`metric${i.toString().padStart(4, "0")}:${"x".repeat(70)}`, i]));
    const setAttributes = vi.fn();
    cloudflare.mockReturnValue({ ctx: { tracing: { startActiveSpan: (_name: string, cb: (span: unknown) => unknown) => cb({
      spanContext: () => ({ traceId: "0".repeat(32), spanId: "not-a-span-id" }), setAttributes, end() {},
    }) } } });
    await withProviderInvocation(async () => {
      const call = providerCall("test", { provider: "openai", operation: "responses.create", request: { tool_names: [] } });
      await call.run(async () => 1);
      call.assign(() => modelResponse({ usage: { ...fixtureUsage, vendor_details: usage } }, 200));
      call.finish("completed");
    });
    const rows = events();
    expect(rows.length).toBeGreaterThan(1);
    rows.forEach((row, i) => expect(row).toMatchObject({ provider_call_id: rows[0].provider_call_id, part_index: i + 1,
      part_count: rows.length, trace_id: null, span_id: null }));
    expect(Object.assign({}, ...rows.map(row => row.usage?.vendor_details))).toEqual(usage);
    expect(lines.every(line => Buffer.byteLength(line) <= 16 * 1024)).toBe(true);
    const attributes = setAttributes.mock.lastCall![0];
    expect(Object.keys(attributes).length).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(JSON.stringify(attributes))).toBeLessThanOrEqual(8192);
    expect(attributes).toHaveProperty("span_fields_omitted", true);
    expect(attributes).not.toHaveProperty("request.tool_names");
    expect(attributes["usage.input_tokens_details.vendor\\.message"]).toBe(2);
    expect(attributes["usage.input_tokens_details.vendor\\\\\\.tokens"]).toBe(3);
    expect(attributes["usage.input_tokens_details.vendor/tokens"]).toBe(4);
    expect(attributes["usage.input_tokens_details.prompt"]).toBe(5);
    expect(attributes["usage.input_tokens_details.token"]).toBe(6);
  });

  it("combines the unused allowances and emits one cumulative summary after the final SSE failure", async () => {
    let releaseModel!: () => void;
    const waitForModel = new Promise<void>(resolve => { releaseModel = resolve; });
    const wideUsage = { ...fixtureUsage, vendor_details: Object.fromEntries(
      Array.from({ length: 500 }, (_, index) => [`metric${index}:${"x".repeat(70)}`, index])) };
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      await waitForModel;
      return new Response(`data: ${JSON.stringify({ type: "response.incomplete",
        response: { status: "incomplete", usage: wideUsage } })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const client = modelFetch(fetch);
    const browser = await withProviderInvocation(async () => {
      const emit = (size: number, priority = false) => {
        const call = providerCall("test", { provider: "memoia", operation: "test", data: Array.from({ length: size }, () => "x".repeat(200)) });
        call.finish(priority ? "http_error" : "completed");
      };
      for (let i = 0; i < 11; i++) emit(80);
      emit(45);
      emit(40, true);
      emit(80);
      for (let i = 0; i < 30; i++) emit(80, true);
      return playgroundStream(signal => observePlaygroundRequest(() =>
        client.responses.create({ model, stream: true, input: canary }, { signal })), {}, begin());
    });
    expect(summaries()).toEqual([]);
    releaseModel();
    expect(await browser.text()).toContain("Internal Server Error");
    const totalBytes = lines.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);
    expect(totalBytes).toBeLessThanOrEqual(192 * 1024);
    expect(totalBytes).toBeGreaterThan(184 * 1024);
    const logged = (outcome: string) => new Set(events().filter(row => row.outcome === outcome && !row.log_fields_omitted)
      .map(row => row.provider_call_id)).size;
    expect(events().some(row => row.outcome === "http_error" && row.log_fields_omitted)).toBe(true);
    expect(logged("http_error")).toBeGreaterThan(0);
    expect(logged("incomplete")).toBe(0);
    expect(console.error).toHaveBeenLastCalledWith(lines.at(-1));
    expect(summaries()).toEqual([expect.objectContaining({
      event: "provider.call.budget_exhausted", dropped_normal_count: 13 - logged("completed"),
      dropped_priority_count: 32 - logged("http_error"), last_dropped_failure: { provider: "openai", outcome: "incomplete" },
    })]);
  });

  it("preserves the application result and reports a broken Span sink once at error level", async () => {
    const end = vi.fn();
    cloudflare.mockReturnValue({ ctx: { tracing: { startActiveSpan: (_: string, work: (span: unknown) => unknown) =>
      work({ spanContext: () => ({}), setAttributes() { throw new Error(canary); }, end }) } } });
    await withProviderInvocation(async () => {
      const call = providerCall("test", { provider: "memoia" });
      expect(await call.run(async () => 42)).toBe(42);
      call.finish("completed");
    });
    expect(end).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledExactlyOnceWith(lines[0]);
    expect(events()).toMatchObject([{ outcome: "completed", span_error: true }]);
    expect(lines.join()).not.toContain(canary);
  });

  it("isolates projector, formatter, sink and all Span calls from the business result and error", async () => {
    const telemetryError = new Error("telemetry");
    const businessError = new Error("business");
    cloudflare.mockReturnValue({ ctx: { tracing: { startActiveSpan: (_name: string, cb: (span: unknown) => unknown) => {
      cb({ spanContext() { throw telemetryError; }, setAttributes() { throw telemetryError; }, end() { throw telemetryError; } });
      throw telemetryError;
    } } } });
    vi.mocked(console.info).mockImplementation(() => { throw telemetryError; });
    vi.mocked(console.error).mockImplementation(() => { throw telemetryError; });
    const work = vi.fn().mockResolvedValueOnce(42).mockRejectedValueOnce(businessError);
    await withProviderInvocation(async () => {
      const ok = providerCall("test", { provider: "memoia" });
      ok.assign(() => { throw telemetryError; });
      expect(await ok.run(work)).toBe(42);
      ok.finish("completed");
      const bad = providerCall("test", { provider: "memoia", invalid: { toJSON() { throw telemetryError; } } });
      await expect(bad.run(work)).rejects.toBe(businessError);
      bad.finish("http_error");
    });
    expect(work).toHaveBeenCalledTimes(2);
  });
});
