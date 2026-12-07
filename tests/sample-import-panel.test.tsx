// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import messages from "@/messages/en.json";

const mocks = vi.hoisted(() => ({
  createMemoiaUser: vi.fn(),
  importUserBlob: vi.fn(),
  flushUserBlob: vi.fn(),
  flushUserMaintenance: vi.fn(),
  queryUserFacts: vi.fn(),
  listUsageEvents: vi.fn(),
  getOperation: vi.fn(),
  retryOperation: vi.fn(),
  deleteUserByUid: vi.fn(),
  getProjectUserMemories: vi.fn(),
  getProjectUsers: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

const emptyRuntime = { thread: { getState: () => ({ isRunning: false }), cancelRun: vi.fn(), import: vi.fn() } };
vi.mock("@assistant-ui/react-data-stream", () => ({ useDataStreamRuntime: () => emptyRuntime }));
vi.mock("@assistant-ui/react", () => ({ AssistantRuntimeProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/assistant-ui/assistant-sidebar", () => ({ AssistantSidebar: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/assistant-ui/thread", () => ({ Thread: () => null }));
vi.mock("@/components/user-memory", () => ({ UserMemory: () => null }));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock("@/api/models/memobase", () => ({
  scopeHeaders: () => ({}),
  getPlaygroundMemoryPart: vi.fn(),
  manageProjectUserMemory: vi.fn(),
  getPlaygroundImportStatus: vi.fn(),
  getPlaygroundAppendStatus: vi.fn(),
  insertMessages: vi.fn(),
  sealPlaygroundAppend: vi.fn(),
  initializePlaygroundUser: vi.fn(),
  deleteUserByUid: mocks.deleteUserByUid,
  getProjectUserMemories: mocks.getProjectUserMemories,
  getProjectUsers: mocks.getProjectUsers,
}));
vi.mock("@/api/models/memoia", () => ({
  USAGE_EVENTS_PAGE_SIZE: 50,
  createMemoiaUser: mocks.createMemoiaUser,
  importUserBlob: mocks.importUserBlob,
  flushUserBlob: mocks.flushUserBlob,
  flushUserMaintenance: mocks.flushUserMaintenance,
  queryUserFacts: mocks.queryUserFacts,
  listUsageEvents: mocks.listUsageEvents,
  getOperation: mocks.getOperation,
  retryOperation: mocks.retryOperation,
}));

import Playground from "@/components/project/tabs/playground";
import SampleImportPanel from "@/components/project/tabs/sample-import-panel";

const baseProject = {
  endpoint_url: "worker",
  endpoint_token: "",
  project_id: "luvel-test",
  config_yaml: "",
};

const text = messages.sampleImport;
const testUid = "11111111-1111-4111-8111-111111111111";
const otherUid = "22222222-2222-4222-8222-222222222222";
const scope = { endpoint: "worker", projectId: "luvel-test", userId: testUid };
const sourceId = "accept:batch";
const unknown = { code: 503, data: null, message: "OUTCOME_UNKNOWN" };
const ok = <T,>(data: T) => ({ code: 0, data });
const operation = (id: string, kind: string, status: string) => ({
  operation_id: id, kind, status, source_id: sourceId, blob_id: sourceId, result: null, error: null,
});
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const userInput = () => screen.getByPlaceholderText(text.userIdPlaceholder) as HTMLInputElement;

function renderPanel() {
  return render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
      <SampleImportPanel project={baseProject} />
    </NextIntlClientProvider>
  );
}

async function createTestUser() {
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(testUid);
  fireEvent.click(button(text.createUser));
  await screen.findByText(text.sessionUserBadge);
}

function prepareSample() {
  fireEvent.change(screen.getByLabelText(text.sourceIdLabel), { target: { value: sourceId } });
  fireEvent.change(screen.getByPlaceholderText(text.contentPlaceholder), { target: { value: "Sample one" } });
}

function renderPlayground(sampleImportEnabled?: boolean) {
  return render(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
      <Playground project={{ ...baseProject, sample_import_enabled: sampleImportEnabled }} />
    </NextIntlClientProvider>
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.createMemoiaUser.mockImplementation(async (_scope, { id }) => ok({ id }));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ enabled: false })));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("hides Sample Import when sample_import_enabled is absent or false", async () => {
  const first = renderPlayground(undefined);
  await screen.findByText(messages.project.playground.notConfigured);
  expect(screen.queryByText(messages.sampleImport.title)).toBeNull();
  first.unmount();

  renderPlayground(false);
  await screen.findByText(messages.project.playground.notConfigured);
  expect(screen.queryByText(messages.sampleImport.title)).toBeNull();
});

it("runs the browser Sample Import loop alongside unconfigured chat notice", async () => {
  const createdUid = testUid;
  const appendOpId = "22222222-2222-4222-8222-222222222222";
  const factOpId = "33333333-3333-4333-8333-333333333333";
  const maintOpId = "44444444-4444-4444-8444-444444444444";

  mocks.createMemoiaUser.mockResolvedValue({ code: 0, data: { id: createdUid } });
  mocks.importUserBlob.mockImplementation(async (_scope, input) => ({
    code: 0,
    data: {
      operation_id: appendOpId,
      kind: "append",
      status: "staged",
      source_id: input.source_id,
      blob_id: input.source_id,
      result: null,
      error: null,
    },
  }));
  mocks.flushUserBlob.mockImplementation(async (_scope, input) => ({
    code: 0,
    data: {
      operation_id: factOpId,
      kind: "fact_flush",
      status: "processing",
      source_id: input.blob_id,
      blob_id: input.blob_id,
      result: null,
      error: null,
    },
  }));
  mocks.getOperation.mockResolvedValue({
    code: 0,
    data: {
      operation_id: factOpId,
      kind: "fact_flush",
      status: "completed",
      source_id: "accept:test",
      blob_id: "accept:test",
      result: { fact_ids: ["f1"], profile_ids: [], event_ids: [] },
      error: null,
    },
  });
  mocks.queryUserFacts.mockResolvedValue({
    code: 0,
    data: {
      facts: [
        {
          id: "55555555-5555-4555-8555-555555555555",
          content: "User moved to Kyoto",
          source_id: "accept:test",
          blob_id: "accept:test",
          score: 1,
          occurred_at: "2026-12-07T04:44:51Z",
          evidence: {
            fact_id: "55555555-5555-4555-8555-555555555555",
            blob_id: "accept:test",
            content: "User moved to Kyoto",
            subject: "user",
            reporter: "user",
            certainty: "asserted",
            revision: 1,
            support_groups: [["msg-1"]],
            fact_time: {
              start: "2026-04-01",
              end: "2026-04-30",
              precision: "month",
              evidence: [{ message_id: "msg-1", expression: "April 2026" }],
            },
          },
        },
      ],
    },
  });
  mocks.flushUserMaintenance.mockResolvedValue({
    code: 0,
    data: {
      operation_id: maintOpId,
      kind: "flush",
      status: "completed",
      source_id: null,
      blob_id: null,
      result: { blob_ids: ["accept:test"], profile_ids: ["p1"], event_ids: [] },
      error: null,
    },
  });
  mocks.getProjectUserMemories.mockResolvedValue({
    code: 0,
    data: {
      profiles: [{ id: "p1", topic: "life", sub_topic: "city", content: "Lives in Kyoto", source_ids: ["accept:test"], created_at: "2026-12-07T00:00:00Z", updated_at: "2026-12-07T00:00:00Z" }],
      events: [],
      maintenance: { pending_blob_count: 0, flushes: [] },
    },
  });
  mocks.listUsageEvents.mockResolvedValue({
    code: 0,
    data: {
      project_id: "luvel-test",
      next_cursor: null,
      events: [
        {
          id: "66666666-6666-4666-8666-666666666666",
          user_id: createdUid,
          occurred_at: "2026-12-07T04:45:00Z",
          kind: "fact_extraction",
          provider: "openai",
          model: "gpt-6.1-terra",
          service_tier: "flex",
          input_tokens: 320,
          output_tokens: 80,
          cached_tokens: 128,
        },
      ],
    },
  });
  mocks.deleteUserByUid.mockResolvedValue({ code: 0, data: null, message: "ok" });

  renderPlayground(true);
  await screen.findByText(messages.project.playground.notConfigured);
  expect(screen.getByText(messages.sampleImport.title)).toBeTruthy();
  expect(screen.getByText(messages.sampleImport.autoMaintenanceHint)).toBeTruthy();

  // 1. Create random user
  await createTestUser();
  await waitFor(() => expect(mocks.createMemoiaUser).toHaveBeenCalledOnce());
  expect(await screen.findByText(messages.sampleImport.sessionUserBadge)).toBeTruthy();

  // 2. Edit message in form and round-trip through JSON mode
  fireEvent.change(screen.getByPlaceholderText(messages.sampleImport.contentPlaceholder), {
    target: { value: "I moved to Kyoto in April 2026." },
  });
  fireEvent.change(screen.getByLabelText(text.sourceIdLabel), { target: { value: "accept:test" } });
  fireEvent.change(screen.getByLabelText(text.messageIdLabel), { target: { value: " msg-1 " } });
  fireEvent.change(screen.getByLabelText(text.visualDescriptionLabel), { target: { value: " Kyoto street " } });
  const occurredAt = (screen.getByLabelText(text.occurredAtLabel) as HTMLInputElement).value;
  fireEvent.click(screen.getByRole("button", { name: messages.sampleImport.modeJson }));
  const jsonArea = screen.getByLabelText(messages.sampleImport.jsonLabel) as HTMLTextAreaElement;
  expect(jsonArea.value).toContain("Asia/Shanghai");
  expect(jsonArea.value).toContain("I moved to Kyoto in April 2026.");
  fireEvent.click(screen.getByRole("button", { name: messages.sampleImport.modeForm }));

  // 3. Stage & Flush Fact + poll to completed
  fireEvent.click(screen.getByRole("button", { name: messages.sampleImport.stageButton }));
  await screen.findByText(new RegExp(appendOpId));
  expect(mocks.importUserBlob).toHaveBeenCalledWith(scope, {
    source_id: "accept:test",
    idempotency_key: expect.stringMatching(/^accept:append:/),
    messages: [{
      message_id: " msg-1 ", role: "user", content: "I moved to Kyoto in April 2026.",
      occurred_at: occurredAt, time_zone: "Asia/Shanghai", visual_description: " Kyoto street ",
    }],
  });

  fireEvent.click(screen.getByRole("button", { name: messages.sampleImport.flushFactButton }));
  await screen.findByText("processing");
  expect(mocks.flushUserBlob).toHaveBeenCalledWith(scope, {
    blob_id: "accept:test",
    idempotency_key: expect.stringMatching(/^accept:fact:/),
    append_operation_ids: [appendOpId],
  });
  await waitFor(() => expect(mocks.getOperation).toHaveBeenCalledWith(
    { endpoint: "worker", projectId: "luvel-test", userId: createdUid },
    null,
    factOpId
  ), { timeout: 3500 });
  await screen.findByText("completed");

  // 4. Query Facts
  fireEvent.click(screen.getByRole("button", { name: messages.sampleImport.queryFacts }));
  await screen.findByText("User moved to Kyoto");
  expect(screen.getByText("asserted")).toBeTruthy();
  expect(screen.getByText(/2026-04-01 \/ 2026-04-30 · month/)).toBeTruthy();

  // 5. Maintenance & Memories
  fireEvent.click(screen.getByRole("button", { name: messages.sampleImport.flushMaintenance }));
  await waitFor(() => expect(mocks.flushUserMaintenance).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: messages.sampleImport.readMemories }));
  await screen.findByText("Lives in Kyoto");

  // 6. Read usage_events
  fireEvent.click(screen.getByRole("button", { name: messages.sampleImport.readUsage }));
  await screen.findByText("gpt-6.1-terra");
  expect(screen.getByText("128")).toBeTruthy();
  expect(button(text.deleteUser).disabled).toBe(false);

  // 7. Delete test user with double confirmation + cascade warning
  fireEvent.click(screen.getByRole("button", { name: messages.sampleImport.deleteUser }));
  await screen.findByText(messages.sampleImport.deleteConfirmTitle);
  expect(screen.getByText(messages.sampleImport.deleteConfirmDescription)).toBeTruthy();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: messages.sampleImport.confirmDelete }));
  });
  await waitFor(() =>
    expect(mocks.deleteUserByUid).toHaveBeenCalledWith({
      endpoint: "worker",
      projectId: "luvel-test",
      userId: createdUid,
    })
  );
});

it("deletes only a panel-created user and keeps the confirmation target fixed", async () => {
  renderPanel();
  fireEvent.change(userInput(), { target: { value: otherUid } });
  expect(button(text.deleteUser).disabled).toBe(true);
  expect(screen.getByText(text.deleteManualWarning)).toBeTruthy();
  fireEvent.click(button(text.deleteUser));
  expect(screen.queryByRole("alertdialog")).toBeNull();

  const request = Promise.withResolvers<ReturnType<typeof ok<{ id: string }>>>();
  mocks.createMemoiaUser.mockReturnValueOnce(request.promise);
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(testUid);
  fireEvent.click(button(text.createUser));
  expect(screen.getByText(testUid)).toBeTruthy();
  expect(userInput().disabled).toBe(true);
  expect(button(text.deleteUser).disabled).toBe(true);
  await act(async () => request.resolve(ok({ id: testUid })));
  expect(button(text.deleteUser).disabled).toBe(false);

  mocks.importUserBlob.mockResolvedValue(ok(operation("append-1", "append", "staged")));
  prepareSample();
  await act(async () => fireEvent.click(button(text.stageButton)));
  expect(button(text.deleteUser).disabled).toBe(true);
  expect(screen.getByText(text.deleteUsageReminder)).toBeTruthy();
  mocks.listUsageEvents.mockResolvedValueOnce({ code: 503, data: null });
  await act(async () => fireEvent.click(button(text.readUsage)));
  expect(button(text.deleteUser).disabled).toBe(true);
  mocks.listUsageEvents.mockResolvedValueOnce(ok({ events: [], next_cursor: null }));
  await act(async () => fireEvent.click(button(text.readUsage)));
  expect(button(text.deleteUser).disabled).toBe(false);

  const deletion = Promise.withResolvers<ReturnType<typeof ok<null>>>();
  mocks.deleteUserByUid.mockReturnValueOnce(deletion.promise);
  const create = button(text.createUser);
  const input = userInput();
  fireEvent.click(button(text.deleteUser));
  const dialog = await screen.findByRole("alertdialog");
  expect(within(dialog).getByText(testUid)).toBeTruthy();
  expect(create.disabled).toBe(true);
  expect(input.disabled).toBe(true);
  fireEvent.change(input, { target: { value: otherUid } });
  expect(within(dialog).getByText(testUid)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: text.confirmDelete }));
  expect(mocks.deleteUserByUid).toHaveBeenCalledExactlyOnceWith(scope);
  expect(create.disabled).toBe(true);
  expect(input.disabled).toBe(true);
  await act(async () => deletion.resolve(ok(null)));
  expect(userInput().value).toBe("");
});

it("keeps the proposed UUID after a timeout and selects it only after the original UUID is found", async () => {
  renderPanel();
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(testUid);
  mocks.createMemoiaUser.mockRejectedValueOnce(new Error("timed out"));
  await act(async () => fireEvent.click(button(text.createUser)));
  expect(screen.getByText(testUid)).toBeTruthy();
  expect(mocks.createMemoiaUser).toHaveBeenCalledWith({ endpoint: "worker", projectId: "luvel-test" }, { id: testUid });
  expect(button(text.createUser).disabled).toBe(true);
  fireEvent.click(button(text.createUser));
  expect(mocks.createMemoiaUser).toHaveBeenCalledOnce();

  mocks.getProjectUsers.mockResolvedValueOnce(ok({ users: [{ id: otherUid, project_id: scope.projectId }] }));
  await act(async () => fireEvent.click(button(text.checkCreatedUser)));
  expect(mocks.getProjectUsers).toHaveBeenCalledWith({ endpoint: "worker", projectId: "luvel-test" }, testUid, "updated_at", true, 1, 0);
  expect(button(text.createUser).disabled).toBe(true);
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  fireEvent.click(button(text.abandonCreate));
  expect(button(text.createUser).disabled).toBe(true);
  mocks.getProjectUsers.mockResolvedValueOnce(ok({ users: [{ id: testUid, project_id: scope.projectId }] }));
  await act(async () => fireEvent.click(button(text.checkCreatedUser)));
  expect(userInput().value).toBe(testUid);
  expect(button(text.deleteUser).disabled).toBe(false);

  mocks.createMemoiaUser.mockResolvedValueOnce(unknown);
  vi.spyOn(crypto, "randomUUID").mockReturnValueOnce(otherUid);
  await act(async () => fireEvent.click(button(text.createUser)));
  expect(screen.getByText(otherUid)).toBeTruthy();
  fireEvent.click(button(text.abandonCreate));
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(button(text.createUser).disabled).toBe(false);
  expect(userInput().value).toBe(testUid);
});

it.each([
  ["Stage", text.stageButton, mocks.importUserBlob],
  ["Fact", text.flushFactButton, mocks.flushUserBlob],
  ["Maintenance", text.flushMaintenance, mocks.flushUserMaintenance],
] as const)("protects the %s key until explicit abandonment", async (kind, action, write) => {
  renderPanel();
  fireEvent.change(userInput(), { target: { value: testUid } });
  prepareSample();
  if (kind === "Fact") {
    mocks.importUserBlob.mockResolvedValueOnce(ok(operation("append-1", "append", "staged")));
    await act(async () => fireEvent.click(button(text.stageButton)));
  }
  write.mockResolvedValue(unknown);
  await act(async () => fireEvent.click(button(action)));
  const key = write.mock.calls[0][1].idempotency_key;
  expect(screen.getByText(new RegExp(key))).toBeTruthy();
  expect(button(action).disabled).toBe(true);
  fireEvent.click(button(action));
  expect(write).toHaveBeenCalledOnce();
  mocks.getOperation.mockResolvedValueOnce({ code: 404, data: null });
  await act(async () => fireEvent.click(button(text.queryOriginalKey)));
  expect(mocks.getOperation).toHaveBeenCalledExactlyOnceWith(scope, key);
  expect(button(action).disabled).toBe(true);

  vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  fireEvent.click(button(text.abandonKey));
  expect(button(action).disabled).toBe(true);
  fireEvent.click(button(text.abandonKey));
  expect(button(action).disabled).toBe(false);
  expect(screen.queryByText(new RegExp(key))).toBeNull();
  await act(async () => fireEvent.click(button(action)));
  expect(write).toHaveBeenCalledTimes(2);
  expect(write.mock.calls[1][1].idempotency_key).not.toBe(key);
});

it.each(["acknowledgement", "original key"])("keeps new appends for the next flush after acceptance by %s", async (acceptance) => {
  renderPanel();
  fireEvent.change(userInput(), { target: { value: testUid } });
  prepareSample();
  mocks.importUserBlob
    .mockResolvedValueOnce(ok(operation("append-1", "append", "staged")))
    .mockResolvedValueOnce(ok(operation("append-2", "append", "staged")));
  await act(async () => fireEvent.click(button(text.stageButton)));

  const completed = ok(operation("fact-1", "fact_flush", "completed"));
  const firstFlush = Promise.withResolvers<typeof completed | typeof unknown>();
  mocks.flushUserBlob.mockReturnValueOnce(firstFlush.promise)
    .mockResolvedValueOnce(ok(operation("fact-2", "fact_flush", "completed")));
  fireEvent.click(button(text.flushFactButton));
  const key = mocks.flushUserBlob.mock.calls[0][1].idempotency_key;
  fireEvent.change(screen.getByPlaceholderText(text.contentPlaceholder), { target: { value: "Sample two" } });
  fireEvent.change(screen.getByLabelText(text.messageIdLabel), { target: { value: "msg-2" } });
  await act(async () => fireEvent.click(button(text.stageButton)));
  await act(async () => firstFlush.resolve(acceptance === "acknowledgement" ? completed : unknown));
  if (acceptance === "original key") {
    mocks.getOperation.mockResolvedValueOnce(completed);
    await act(async () => fireEvent.click(button(text.queryOriginalKey)));
    expect(mocks.getOperation).toHaveBeenCalledExactlyOnceWith(scope, key);
  }

  expect(screen.queryByText(/append-1/)).toBeNull();
  expect(screen.getByText(/append-2/)).toBeTruthy();
  await act(async () => fireEvent.click(button(text.flushFactButton)));
  expect(mocks.flushUserBlob).toHaveBeenNthCalledWith(1, scope,
    { blob_id: sourceId, idempotency_key: key, append_operation_ids: ["append-1"] });
  expect(mocks.flushUserBlob).toHaveBeenNthCalledWith(2, scope,
    { blob_id: sourceId, idempotency_key: expect.any(String), append_operation_ids: ["append-2"] });
  expect(button(text.flushFactButton).disabled).toBe(true);
});

it("does not reuse a generated message ID after removing a row", () => {
  renderPanel();
  fireEvent.click(button(text.addMessage));
  fireEvent.click(button(text.addMessage));
  fireEvent.click(screen.getAllByRole("button", { name: text.removeMessage })[1]);
  fireEvent.click(button(text.addMessage));
  expect(screen.getAllByLabelText<HTMLInputElement>(text.messageIdLabel).map((input) => input.value))
    .toEqual(["msg-1", "msg-3", "msg-4"]);
});

it("clears usage rows and cursor when date or user changes and ignores the old page", async () => {
  renderPanel();
  fireEvent.change(userInput(), { target: { value: testUid } });
  const date = screen.getByLabelText(text.usageSection);
  fireEvent.change(date, { target: { value: "2026-12-06" } });
  const page = (model: string, next_cursor: string | null) => ok({
    events: [{ id: model, model, occurred_at: "2026-12-06T00:00:00Z" }], next_cursor,
  });
  const oldPage = Promise.withResolvers<ReturnType<typeof page>>();
  mocks.listUsageEvents
    .mockResolvedValueOnce(page("old-date", "old-cursor"))
    .mockReturnValueOnce(oldPage.promise)
    .mockResolvedValueOnce(page("new-date", null));
  await act(async () => fireEvent.click(button(text.readUsage)));
  expect(screen.getByText("old-date")).toBeTruthy();
  const loadMore = messages.project.usage.events.loadMore;
  fireEvent.click(button(loadMore));
  expect(mocks.listUsageEvents).toHaveBeenNthCalledWith(2, { endpoint: scope.endpoint, projectId: scope.projectId },
    { date: "2026-12-06", user_id: testUid, limit: 50, cursor: "old-cursor" }, expect.any(AbortSignal));

  fireEvent.change(date, { target: { value: "2026-12-07" } });
  expect(screen.queryByText("old-date")).toBeNull();
  expect(screen.queryByRole("button", { name: loadMore })).toBeNull();
  await act(async () => fireEvent.click(button(text.readUsage)));
  expect(mocks.listUsageEvents).toHaveBeenNthCalledWith(3, { endpoint: scope.endpoint, projectId: scope.projectId },
    { date: "2026-12-07", user_id: testUid, limit: 50 }, expect.any(AbortSignal));
  await act(async () => oldPage.resolve(page("late-old-date", "stale-cursor")));
  expect(screen.queryByText("late-old-date")).toBeNull();
  expect(screen.getByText("new-date")).toBeTruthy();
  fireEvent.change(userInput(), { target: { value: otherUid } });
  expect(screen.queryByText("new-date")).toBeNull();
});

it("does not restart stopped auto-polling when a manual status query returns late", async () => {
  vi.useFakeTimers();
  renderPanel();
  fireEvent.change(userInput(), { target: { value: testUid } });
  const processing = ok(operation("maintenance-1", "flush", "processing"));
  mocks.flushUserMaintenance.mockResolvedValueOnce(processing);
  const manual = Promise.withResolvers<typeof processing>();
  mocks.getOperation.mockReturnValueOnce(manual.promise);
  await act(async () => fireEvent.click(button(text.flushMaintenance)));
  fireEvent.click(button(text.queryOperation));
  fireEvent.click(button(text.stopPolling));
  await act(async () => manual.resolve(processing));
  expect(screen.queryByRole("button", { name: text.stopPolling })).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(4000));
  expect(mocks.getOperation).toHaveBeenCalledOnce();
});
