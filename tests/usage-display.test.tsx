// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import messages from "@/messages/en.json";

const api = vi.hoisted(() => ({ usage: vi.fn(), events: vi.fn(), push: vi.fn(), error: vi.fn() }));
vi.mock("@/api/models/memobase", () => ({ getProjectUsage: api.usage }));
vi.mock("@/api/models/memoia", () => ({ listUsageEvents: api.events, USAGE_EVENTS_PAGE_SIZE: 50 }));
vi.mock("next/navigation", () => { const router = { push: api.push }; return { useRouter: () => router }; });
vi.mock("sonner", () => ({ toast: { error: api.error } }));
vi.mock("recharts", () => ({ BarChart: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Bar: () => null, CartesianGrid: () => null, XAxis: () => null }));
vi.mock("@/components/ui/chart", () => ({ ChartContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ChartTooltip: () => null, ChartTooltipContent: () => null }));
import Usage from "@/components/project/tabs/usage";

const project = { endpoint_url: "https://memoia.invalid", endpoint_token: "fixture", config_yaml: "" };
const day = (usage_complete = true) => ({ date: "2026-10-09", total_insert: 0, total_success_insert: 0,
  total_input_token: 0, total_output_token: 0, usage_complete });
const response = (usages = [day()]) => ({ code: 0, data: { usages } });
const view = (token = project.endpoint_token, projectId?: string) => <NextIntlClientProvider locale="en" timeZone="UTC" messages={messages}>
  <Usage project={{ ...project, endpoint_token: token, project_id: projectId }} />
</NextIntlClientProvider>;
const emptyEvents = () => ({ code: 0, data: { project_id: "project-a", events: [], next_cursor: null } });
beforeEach(() => {
  vi.resetAllMocks();
  api.events.mockResolvedValue(emptyEvents());
});
afterEach(cleanup);

it("shows zero only for successfully loaded empty statistics", async () => {
  api.usage.mockResolvedValue(response());
  render(view());
  await screen.findByRole("button", { name: /Token Usage 7d 0/ });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
});

it.each(["rejected", "transport"])("shows unavailable, not zero, on %s failure and permits retry", async (failure) => {
  if (failure === "rejected") api.usage.mockResolvedValue({ code: 503, message: "unavailable" });
  else api.usage.mockRejectedValue(new Error("offline"));
  render(view());
  expect((await screen.findByRole("alert")).textContent).toBe(messages.project.usage.unavailable);
  expect(screen.queryByRole("button", { name: /Token Usage/ })).toBeNull();
  expect(screen.getByText(messages.project.usage.events.title)).toBeTruthy();
  await screen.findByText(messages.project.usage.events.empty);
  api.usage.mockResolvedValue(response());
  fireEvent.click(screen.getByRole("button", { name: messages.project.retry }));
  await screen.findByRole("button", { name: /Token Usage 7d 0/ });
});

it("labels unknown calls without presenting the subtotal as complete usage", async () => {
  api.usage.mockResolvedValue(response([{ ...day(false), total_input_token: 10, total_output_token: 5 }]));
  render(view());
  expect((await screen.findByRole("status")).textContent).toBe(messages.project.usage.incomplete);
  expect(screen.getByRole("button", { name: /Token Usage 7d 15/ })).toBeTruthy();
});

it("aborts and ignores late statistics from the previously selected project", async () => {
  let finish!: (value: ReturnType<typeof response>) => void;
  api.usage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  api.usage.mockResolvedValue(response([{ ...day(), total_input_token: 20 }]));
  const mounted = render(view());
  await waitFor(() => expect(api.usage).toHaveBeenCalledTimes(1));
  const signal = api.usage.mock.calls[0][2] as AbortSignal;
  mounted.rerender(view("second-fixture"));
  await screen.findByRole("button", { name: /Token Usage 7d 20/ });
  expect(signal.aborted).toBe(true);
  await act(async () => finish(response([{ ...day(false), total_input_token: 999 }])));
  expect(screen.queryByText("999")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(api.error).not.toHaveBeenCalled();
});

it("renders usage events with null tokens distinct from zero and supports filtering and cursor pagination", async () => {
  const uid = "11111111-1111-4111-8111-111111111111";
  api.usage.mockResolvedValue(response());
  api.events
    .mockResolvedValueOnce({
      code: 0,
      data: {
        project_id: "project-a",
        first_recorded_date: "2026-11-01",
        next_cursor: "cursor-2",
        events: [
          {
            id: "22222222-2222-4222-8222-222222222222",
            user_id: uid,
            occurred_at: "2026-12-07T04:10:00Z",
            kind: "fact_extraction",
            provider: "openai",
            model: "gpt-6.1-terra",
            service_tier: "flex",
            input_tokens: 1200,
            output_tokens: 0,
            cached_tokens: null,
            usage_valid: false,
          },
        ],
      },
    })
    .mockResolvedValueOnce({
      code: 0,
      data: {
        project_id: "project-a",
        next_cursor: null,
        events: [
          {
            id: "33333333-3333-4333-8333-333333333333",
            user_id: uid,
            occurred_at: "2026-12-07T04:11:00Z",
            kind: "embedding",
            provider: "openai",
            model: "text-embedding-3-large",
            service_tier: null,
            input_tokens: 45,
            output_tokens: null,
            cached_tokens: 10,
          },
        ],
      },
    })
    .mockResolvedValueOnce(emptyEvents());

  render(view());
  await screen.findByText("gpt-6.1-terra");
  expect(screen.getByText("flex")).toBeTruthy();
  expect(screen.getByText("1,200")).toBeTruthy();
  expect(screen.getByText(messages.project.usage.events.usageInvalid)).toBeTruthy();
  expect(screen.getByText("Earliest retained UTC date: 2026-11-01")).toBeTruthy();
  expect(screen.getByRole("columnheader", { name: "Occurred At (UTC)" })).toBeTruthy();
  const row = within(screen.getByRole("row", { name: /gpt-6.1-terra/ }));
  const cells = row.getAllByRole("cell");
  expect(cells[6].textContent).toBe("0");
  expect(cells[7].textContent).toBe(`—${messages.project.usage.events.usageInvalid}`);

  fireEvent.click(screen.getByRole("button", { name: messages.project.usage.events.loadMore }));
  await screen.findByText("text-embedding-3-large");
  expect(api.events).toHaveBeenNthCalledWith(
    2,
    { endpoint: project.endpoint_url, projectId: "" },
    expect.objectContaining({ cursor: "cursor-2", limit: 50 }),
    expect.any(AbortSignal)
  );

  const userInput = screen.getByPlaceholderText(messages.project.usage.events.userIdPlaceholder);
  fireEvent.change(userInput, { target: { value: "not-a-uuid" } });
  fireEvent.click(screen.getByRole("button", { name: messages.project.usage.events.apply }));
  expect(screen.getByRole("alert").textContent).toBe(messages.project.usage.events.invalidUserId);
  expect(api.events).toHaveBeenCalledTimes(2);

  fireEvent.change(userInput, { target: { value: uid } });
  fireEvent.change(screen.getByLabelText(messages.project.usage.events.dateLabel), { target: { value: "2026-12-01" } });
  fireEvent.click(screen.getByRole("button", { name: messages.project.usage.events.apply }));
  await waitFor(() => expect(api.events).toHaveBeenCalledTimes(3));
  expect(api.events).toHaveBeenNthCalledWith(
    3,
    { endpoint: project.endpoint_url, projectId: "" },
    { date: "2026-12-01", user_id: uid, limit: 50 },
    expect.any(AbortSignal)
  );
});

it("aborts and clears usage events when switching projects", async () => {
  api.usage.mockResolvedValue(response());
  const eventPage = (projectId: string, model: string) => ({
    code: 0,
    data: {
      project_id: projectId,
      events: [{
        id: model,
        user_id: "11111111-1111-4111-8111-111111111111",
        occurred_at: "2026-12-07T04:10:00Z",
        kind: "fact_extraction",
        model,
      }],
      next_cursor: null,
    },
  });
  const lateEvents = Promise.withResolvers<ReturnType<typeof eventPage>>();
  api.events
    .mockReturnValueOnce(lateEvents.promise)
    .mockResolvedValueOnce(eventPage("project-b", "new-project-model"));

  const mounted = render(view(project.endpoint_token, "project-a"));
  await waitFor(() => expect(api.events).toHaveBeenCalledTimes(1));
  const signal = api.events.mock.calls[0][2] as AbortSignal;

  mounted.rerender(view(project.endpoint_token, "project-b"));
  await waitFor(() => expect(api.events).toHaveBeenCalledTimes(2));
  await screen.findByText("new-project-model");
  expect(signal.aborted).toBe(true);
  await act(async () => lateEvents.resolve(eventPage("project-a", "old-project-model")));
  expect(screen.queryByText("old-project-model")).toBeNull();
  expect(screen.getByText("new-project-model")).toBeTruthy();
});
