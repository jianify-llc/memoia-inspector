import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cookies } from "next/headers";
import type { UsageEvents } from "@jianify/memoia";
import { POST as editMemories } from "@/app/api/memobase/user/[uid]/memories/route";
import { GET as listUsage } from "@/app/api/memoia/usage/events/route";
import { COOKIE_NAME } from "@/utils/memoia/project-credentials";

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => undefined }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));

type UsageEvent = UsageEvents["events"][number];

const origin = "https://inspector.fixture.invalid";
const endpoint = "https://memoia.fixture.invalid";
const projectId = "fixture-project";
const uid = "2a5789fe-15db-4b87-813e-a07cf90ee930";
const eventId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const date = "2026-12-07";
const scopeHeaders = { "x-memoia-endpoint": endpoint, "x-memoia-project": projectId };
const row = {
  id: eventId, user_id: uid, occurred_at: `${date}T00:00:00Z`, kind: "agent_loop", provider: "openai",
  model: "fixture", service_tier: "priority", input_tokens: 5, output_tokens: 3, cached_tokens: 2,
  cache_write_tokens: 1, cache_write_30m_tokens: 0, cache_write_12h_tokens: 1, usage_valid: true,
} satisfies UsageEvent;
const send = vi.fn<typeof fetch>();

beforeEach(() => {
  for (const name of [
    "MEMOIA_HTTP_ORIGIN", "MEMOIA_ACCESS_CLIENT_ID", "MEMOIA_ACCESS_CLIENT_SECRET", "MEMOIA_PROJECT_KEY",
    "INSPECTOR_ACCESS_ISSUER", "INSPECTOR_ACCESS_AUDIENCE", "INSPECTOR_ACCESS_OPERATOR_EMAIL",
  ]) vi.stubEnv(name, undefined);
  vi.mocked(cookies).mockResolvedValue({
    get: (name: string) => name === COOKIE_NAME ? { value: `${endpoint}|fixture-key` } : undefined,
  } as Awaited<ReturnType<typeof cookies>>);
  send.mockReset().mockImplementation(async input => {
    if (String(input) === `${endpoint}/api/project/identity`) return Response.json({ project_id: projectId });
    throw new Error(`Unexpected fixture request: ${String(input)}`);
  });
  vi.stubGlobal("fetch", send);
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function usagePage(events: unknown[], next_cursor: string | null) {
  return { project_id: projectId, first_recorded_date: date, events, next_cursor };
}

function usageRequest(search = `date=${date}`) {
  return new Request(`${origin}/api/memoia/usage/events?${search}`, { headers: scopeHeaders });
}

it("returns UUID and anonymous usage rows and passes the cursor to the next project request", async () => {
  const anonymous: UsageEvent = { ...row, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", user_id: null };
  const firstPage = usagePage([row, anonymous], "next+/=");
  const nextPage = usagePage([{ ...anonymous, id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }], null);
  send.mockResolvedValueOnce(Response.json({ project_id: projectId })).mockResolvedValueOnce(Response.json(firstPage))
    .mockResolvedValueOnce(Response.json({ project_id: projectId })).mockResolvedValueOnce(Response.json(nextPage));

  const first = await listUsage(usageRequest(`date=${date}&limit=2`));
  expect(first.status).toBe(200);
  const firstResult = await first.json();
  expect(firstResult.code).toBe(0);
  expect(firstResult.data).toEqual(firstPage);

  const next = await listUsage(usageRequest(new URLSearchParams({
    date, limit: "2", cursor: firstResult.data.next_cursor,
  }).toString()));
  expect(next.status).toBe(200);
  expect((await next.json()).data).toEqual(nextPage);
  const requests = send.mock.calls.map(([input]) => new URL(String(input)));
  expect(requests.map(url => url.pathname)).toEqual([
    "/api/project/identity", "/api/project/usage/events", "/api/project/identity", "/api/project/usage/events",
  ]);
  expect(Object.fromEntries(requests[1].searchParams)).toEqual({ date, limit: "2" });
  expect(Object.fromEntries(requests[3].searchParams)).toEqual({ date, limit: "2", cursor: firstPage.next_cursor });
});

it.each([
  ["missing user_id", { ...row, user_id: undefined }],
  ["malformed UUID", { ...row, user_id: "not-a-uuid" }],
  ["numeric user_id", { ...row, user_id: 42 }],
])("rejects usage with %s", async (_label, invalid) => {
  send.mockResolvedValueOnce(Response.json({ project_id: projectId }))
    .mockResolvedValueOnce(Response.json(usagePage([row, invalid], null)));

  const response = await listUsage(usageRequest());
  expect(response.status).toBe(502);
  expect(await response.json()).toMatchObject({ code: 502, data: null, message: "INVALID_RESPONSE" });
  expect(send).toHaveBeenCalledTimes(2);
});

it("still validates a supplied usage user filter as a UUID", async () => {
  const response = await listUsage(usageRequest(`date=${date}&user_id=null`));
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ message: "INVALID_INPUT" });
  expect(send).toHaveBeenCalledExactlyOnceWith(`${endpoint}/api/project/identity`, expect.anything());
});

it.each([
  { action: "addEvent", method: "POST", suffix: "", input: { content: "new memory", title: "" },
    payload: { content: "new memory", title: null } },
  { action: "updateEvent", method: "PATCH", suffix: `/${eventId}`, input: { id: eventId, content: "updated memory" },
    payload: { content: "updated memory" } },
])("keeps $action on the existing memory editor route", async ({ action, method, suffix, input, payload }) => {
  send.mockResolvedValueOnce(Response.json({ project_id: projectId })).mockResolvedValueOnce(
    method === "POST" ? Response.json({ id: eventId }, { status: 201 }) : new Response(null, { status: 204 }),
  );
  const request = new Request(`${origin}/api/memobase/user/${uid}/memories`, {
    method: "POST", headers: { ...scopeHeaders, origin, "content-type": "application/json" },
    body: JSON.stringify({ action, ...input }),
  });

  const response = await editMemories(request, { params: Promise.resolve({ uid }) });
  expect(response.status).toBe(200);
  expect(send).toHaveBeenCalledTimes(2);
  const [url, options] = send.mock.calls[1];
  expect(String(url)).toBe(`${endpoint}/api/users/${uid}/events${suffix}`);
  expect(options?.method).toBe(method);
  expect(JSON.parse(String(options?.body))).toEqual(payload);
});
