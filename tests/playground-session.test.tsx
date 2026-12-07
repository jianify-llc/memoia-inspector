// @vitest-environment jsdom
import type { ProjectScope } from "@/api/models/memobase";
import service from "@/api/http";
import { StrictMode } from "react";
import { act, render, fireEvent, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ options: {} as Record<string, unknown>,
  initialize: vi.fn<(id: string, scope: ProjectScope, replaceUserId?: string) => Promise<{ code: number; data: { id: string } | null; message?: string }>>(async id => ({ code: 0, data: { id } })),
  readPart: vi.fn(async (_scope: unknown, part: string) => ({ code: 0, data: part === "maintenance" ? {} : [] })),
  memory: {} as Record<string, unknown>,
  running: false, insert: vi.fn<(...args: unknown[]) => Promise<{ code: number; data: { operation_id: string; status: string } }>>(async () => ({ code: 0, data: { operation_id: "append", status: "staged" } })),
  seal: vi.fn<(...args: unknown[]) => Promise<{ code: number; data: { status: string } }>>(async () => ({ code: 0, data: { status: "completed" } })),
  status: vi.fn<(...args: unknown[]) => Promise<{ code: number; data: { status: string } }>>(async () => ({ code: 0, data: { status: "completed" } })), cancel: vi.fn(), reset: vi.fn() }));
const runtime = { thread: { getState: () => ({ isRunning: state.running }), cancelRun: () => {
  if (!state.running) throw new Error("Empty thread rejects actions");
  state.cancel(); state.running = false;
}, import: state.reset } };
vi.mock("@assistant-ui/react-data-stream", () => ({ useDataStreamRuntime: (options: Record<string, unknown>) => {
  state.options = options; return runtime;
} }));
vi.mock("@assistant-ui/react", () => ({ AssistantRuntimeProvider: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("next-intl", () => { const translate = (key: string) => key; return { useTranslations: () => translate }; });
vi.mock("@/components/assistant-ui/assistant-sidebar", () => ({ AssistantSidebar: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/assistant-ui/thread", () => ({ Thread: () => null }));
vi.mock("@/components/user-memory", () => ({ UserMemory: (props: { onNewUser: () => Promise<void>; onRefresh: () => Promise<void>; isLoading: boolean; profiles: { id: string }[]; events: { id: string }[] }) => {
  state.memory = props;
  return <><button onClick={() => void props.onNewUser()}>New test user</button><button disabled={props.isLoading} onClick={() => void props.onRefresh()}>Refresh test user</button>{props.isLoading ? <span>Loading lists</span> : <span>{[...props.profiles, ...props.events].map(item => item.id).join(",")}</span>}</>;
} }));
vi.mock("@/api/models/memobase", () => ({ getProfile: async () => ({ code: 0, data: [] }),
  getEvent: async () => ({ code: 0, data: [] }), getPlaygroundMaintenance: async () => ({ code: 0, data: { pending_blob_count: 0, flushes: [] } }),
  getPlaygroundMemoryPart: (...args: [unknown, string]) => state.readPart(...args),
  manageProjectUserMemory: vi.fn(),
  initializePlaygroundUser: (...args: Parameters<typeof state.initialize>) => state.initialize(...args),
  insertMessages: (...args: unknown[]) => state.insert(...args), sealPlaygroundAppend: (...args: unknown[]) => state.seal(...args),
  getPlaygroundAppendStatus: vi.fn(), getPlaygroundImportStatus: (...args: unknown[]) => state.status(...args),
  scopeHeaders: () => ({}), deleteUserByUid: vi.fn(), getProjectUserMemories: vi.fn(),
}));

import Playground from "@/components/project/tabs/playground";
const project = { endpoint_url: "https://memoia.example", endpoint_token: "fixture", project_id: "project-a", config_yaml: "" };
type Options = { body: { reference_tokens: string[]; session_id: string; request_id: string; chain_receipt: string | null }; sendExtraMessageFields: boolean;
  onResponse: (response: Response) => Promise<void>; onFinish: (message: unknown) => Promise<void> };
const options = () => state.options as unknown as Options;

beforeEach(() => {
  vi.clearAllMocks();
  state.initialize.mockImplementation(async (id: string) => ({ code: 0, data: { id } }));
  state.readPart.mockImplementation(async (_scope: unknown, part: string) => ({ code: 0, data: part === "maintenance" ? {} : [] }));
  state.running = false;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ enabled: true })));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("retains references under StrictMode and clears them on user replacement, fencing old callbacks", async () => {
  const view = render(<StrictMode><Playground project={project} /></StrictMode>);
  await screen.findByRole("button", { name: "New test user" });
  const old = options();
  expect(old.sendExtraMessageFields).toBe(true);
  await old.onResponse(new Response('8:[{"message_id":"m1","memoia_reference":"signed"}]\n', {
    headers: { "x-playground-request": old.body.request_id, "x-last-user-message": "original", "x-last-user-recorded-at": "2026-10-12T00:00:00Z" },
  }));
  expect(old.body.reference_tokens).toEqual(["signed"]);
  fireEvent.click(screen.getByRole("button", { name: "New test user" }));
  await waitFor(() => expect(state.reset).toHaveBeenCalledWith({ messages: [] }));
  expect(options().body.reference_tokens).toEqual([]);
  await old.onFinish({ id: "reply", role: "assistant", content: [{ type: "text", text: "late" }], createdAt: new Date() });
  expect(state.insert).not.toHaveBeenCalled();
  const latest = options();
  state.running = true;
  view.unmount();
  await latest.onFinish({ id: "reply", role: "assistant", content: [{ type: "text", text: "after unmount" }], createdAt: new Date() });
  expect(state.insert).not.toHaveBeenCalled();
  expect(state.cancel).toHaveBeenCalled();
});

it("two tabs resetting the same user delete once and display the same replacement", async () => {
  const { initializePlaygroundUser } = await vi.importActual<typeof import("@/api/models/memobase")>("@/api/models/memobase");
  state.initialize.mockImplementation(initializePlaygroundUser);
  // jsdom has no Web Locks. Queue callbacks by name just as two same-origin tabs do.
  const queues = new Map<string, Promise<unknown>>();
  const request = vi.fn((name: string, callback: () => Promise<unknown>) => {
    const next = (queues.get(name) ?? Promise.resolve()).then(callback);
    queues.set(name, next.catch(() => {}));
    return next;
  });
  vi.stubGlobal("navigator", Object.create(navigator, { locks: { value: { request } } }));
  const original = crypto.randomUUID();
  let cookie: string | undefined = original;
  vi.spyOn(service, "post").mockImplementation(async (_url, body) => {
    if (body?.action === "prepare") cookie ??= body.id;
    else expect(body?.id).toBe(cookie);
    return { code: 0, data: { id: cookie } };
  });
  let allowDelete!: () => void;
  const deletion = new Promise<void>(resolve => { allowDelete = resolve; });
  const remove = vi.spyOn(service, "delete").mockImplementation(async (_url, _body, headers) => {
    expect(new Headers(headers).get("x-memoia-user")).toBe(original);
    await deletion;
    cookie = undefined;
    return { code: 0 };
  });
  state.readPart.mockImplementation(async (scope, part) => ({
    code: 0, data: part === "profiles" ? [{ id: (scope as { userId: string }).userId }] : [],
  }));
  render(<><Playground project={project} /><Playground project={project} /></>);
  await waitFor(() => expect(screen.getAllByText(original)).toHaveLength(2));
  const [first, second] = screen.getAllByRole("button", { name: "New test user" });
  fireEvent.click(first);
  await waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
  fireEvent.click(second);
  expect(request).toHaveBeenCalledTimes(4);
  expect(screen.queryByRole("button", { name: "New test user" })).toBeNull();
  await act(async () => { allowDelete(); await Promise.all(queues.values()); });
  expect(cookie).toBeTruthy();
  expect(cookie).not.toBe(original);
  await waitFor(() => expect(screen.getAllByText(cookie!)).toHaveLength(2));
  expect(remove).toHaveBeenCalledTimes(1);
});

it("keeps chat unavailable after an uncertain reset and retries the same replacement", async () => {
  render(<Playground project={project} />);
  const reset = await screen.findByRole("button", { name: "New test user" });
  const original = state.initialize.mock.calls[0][0];
  state.initialize.mockResolvedValueOnce({ code: 502, data: null, message: "OUTCOME_UNKNOWN" });
  fireEvent.click(reset);
  const retry = await screen.findByRole("button", { name: "retry" });
  expect(screen.queryByRole("button", { name: "New test user" })).toBeNull();
  const replacement = state.initialize.mock.calls[1];
  expect(replacement[0]).not.toBe(original);
  expect(replacement[2]).toBe(original);
  fireEvent.click(retry);
  await screen.findByRole("button", { name: "New test user" });
  expect(state.initialize.mock.calls[2]).toEqual(replacement);
});

it("can leave a disabled empty Playground without sending an SDK thread action", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ enabled: false })));
  const view = render(<StrictMode><Playground project={project} /></StrictMode>);
  await screen.findByText("notConfigured");
  view.unmount();
  expect(state.cancel).not.toHaveBeenCalled();
});

it("imports only a completed answer, never partial, cancelled or tool-only output", async () => {
  render(<Playground project={project} />);
  await screen.findByRole("button", { name: "New test user" });
  const requestId = options().body.request_id;
  await options().onResponse(new Response('8:[{"message_id":"m1","memoia_reference":"signed"}]\n', {
    headers: { "x-playground-request": requestId, "x-last-user-message": "original", "x-last-user-recorded-at": "2026-10-12T00:00:00Z" },
  }));
  const reply = { id: "a1", role: "assistant", content: [{ type: "text", text: "partial" }], createdAt: new Date(),
    metadata: { unstable_annotations: [{ session_id: options().body.session_id, request_id: requestId, chain_receipt: "signed-chain" }] } };
  for (const status of [undefined, { type: "running" }, { type: "incomplete", reason: "error" },
    { type: "incomplete", reason: "cancelled" }, { type: "complete", reason: "unknown" }]) {
    await options().onFinish({ ...reply, status });
    expect(options().body.chain_receipt).toBeNull();
  }
  expect(state.insert).not.toHaveBeenCalled();
  await options().onFinish({ ...reply, status: { type: "requires-action", reason: "tool-calls" } });
  expect(options().body.chain_receipt).toBe("signed-chain");
  expect(state.insert).not.toHaveBeenCalled();
  await options().onFinish({ ...reply, status: { type: "complete", reason: "stop" } });
  expect(options().body.chain_receipt).toBe("signed-chain");
  expect(state.insert).toHaveBeenCalledTimes(1);
});

it("ignores a delayed completion from a superseded request", async () => {
 render(<Playground project={project} />);
 await screen.findByRole("button", { name: "New test user" });
 const session = options().body.session_id;
 const oldRequest = options().body.request_id;
 const newRequest = options().body.request_id;
 const completed = (request: string, receipt: string) => ({ id: "reply", role: "assistant", content: [], status: { type: "complete", reason: "stop" }, metadata: { unstable_annotations: [{ session_id: session, request_id: request, chain_receipt: receipt }] } });
 await options().onFinish(completed(newRequest, "new-chain"));
 await options().onFinish(completed(oldRequest, "old-chain"));
 expect(options().body.chain_receipt).toBe("new-chain");
 expect(state.insert).not.toHaveBeenCalled();
});

it("seals successive turns in the same session in order without blocking chat", async () => {
  const view = render(<Playground project={project} />);
  await screen.findByRole("button", { name: "New test user" });
  let release!: (value: { code: number; data: { status: string } }) => void;
  state.seal.mockResolvedValueOnce({ code: 0, data: { status: "processing" } });
  state.status.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const session = options().body.session_id;
  const finish = (request: string, id: string) => options().onFinish({ id, role: "assistant", content: [{ type: "text", text: id }],
    createdAt: new Date(), status: { type: "complete", reason: "stop" },
    metadata: { unstable_annotations: [{ session_id: session, request_id: request, chain_receipt: `receipt-${id}` }] } });
  const first = options().body.request_id;
  const pendingFirst = finish(first, "first");
  await waitFor(() => expect(state.seal).toHaveBeenCalledTimes(1));
  const second = options().body.request_id;
  const pendingSecond = finish(second, "second");
  await waitFor(() => expect(state.insert).toHaveBeenCalledTimes(2));
  expect(state.seal).toHaveBeenCalledTimes(1);
  view.unmount();
  await waitFor(() => expect(state.status).toHaveBeenCalledTimes(1), { timeout: 3500 });
  release({ code: 0, data: { status: "completed" } });
  await Promise.all([pendingFirst, pendingSecond]);
  expect(state.insert).toHaveBeenCalledTimes(2);
  expect(state.seal).toHaveBeenCalledTimes(2);
  expect(state.insert.mock.calls[0][1]).toMatchObject({ sessionId: session, idempotencyKey: "first" });
  expect(state.insert.mock.calls[1][1]).toMatchObject({ sessionId: session, idempotencyKey: "second" });
});


it("retries an uncertain initialization with the same identity and keeps chat unavailable until confirmed", async () => {
  state.initialize.mockResolvedValueOnce({ code: 502, data: null, message: "OUTCOME_UNKNOWN" });
  render(<Playground project={project} />);
  fireEvent.click(await screen.findByRole("button", { name: "retry" }));
  await screen.findByRole("button", { name: "New test user" });
  expect(state.initialize).toHaveBeenCalledTimes(2);
  expect(state.initialize.mock.calls[0][0]).toBe(state.initialize.mock.calls[1][0]);
  expect(state.memory.canEditEvents).toBe(false);
});

it("shows memory lists while maintenance is pending and ignores a late failure after refresh", async () => {
  let failMaintenance!: (error: Error) => void;
  let maintenanceReads = 0;
  const latestMaintenance = { pending_blob_count: 2, flushes: [] };
  state.readPart.mockImplementation(async (_scope, part) => {
    if (part === "maintenance") {
      maintenanceReads++;
      if (maintenanceReads === 1) return new Promise((_resolve, reject) => { failMaintenance = reject; });
      return { code: 0, data: latestMaintenance };
    }
    return { code: 0, data: [{ id: part }] };
  });
  render(<Playground project={project} />);
  await screen.findByRole("button", { name: "New test user" });
  await waitFor(() => expect(state.memory.profiles).toEqual([{ id: "profiles" }]));
  expect(state.memory.events).toEqual([{ id: "events" }]);
  await screen.findByText("profiles,events");
  expect(screen.queryByText("Loading lists")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh test user" }));
  await waitFor(() => expect(state.memory.maintenance).toEqual(latestMaintenance));
  await act(async () => { failMaintenance(new Error("timeout")); });
  expect(state.memory.maintenance).toEqual(latestMaintenance);
});
