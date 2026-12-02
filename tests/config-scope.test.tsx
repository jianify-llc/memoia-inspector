// @vitest-environment jsdom
import { render, fireEvent, screen, waitFor, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ router: { push: vi.fn() }, translate: (key: string) => key, validate: () => ({ valid: true }), context: vi.fn(), getConfig: vi.fn(), update: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => state.router }));
vi.mock("next-intl", () => ({ useTranslations: () => state.translate }));
vi.mock("next-themes", () => ({ useTheme: () => ({ theme: "light" }) }));
vi.mock("next/link", () => ({ default: ({ children }: { children: React.ReactNode }) => <span>{children}</span> }));
vi.mock("@uiw/react-codemirror", () => ({ default: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => <textarea aria-label="config" value={value} onChange={event => onChange(event.target.value)} /> }));
vi.mock("@/lib/validate-config-yaml", () => ({ useValidateConfigYaml: () => ({ validate: state.validate }) }));
vi.mock("@/components/project/sections", () => ({ useProjectSection: () => ({ id: "config" }) }));
vi.mock("@/components/project/tabs/api-keys", () => ({ default: () => null }));
vi.mock("@/components/project/tabs/users", () => ({ default: () => null }));
vi.mock("@/components/project/tabs/usage", () => ({ default: () => null }));
vi.mock("@/components/project/tabs/playground", () => ({ default: () => null }));
vi.mock("@/components/project/tabs/project-admin", () => ({ default: () => null }));
vi.mock("@/utils/memoia/client", () => ({ getProjectContext: state.context }));
vi.mock("@/api/models/memobase", () => ({ getConfig: state.getConfig, updateConfig: state.update }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
import ProjectPage from "@/app/page";

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("keeps the saved draft bound to its original project after another tab switches credentials", async () => {
  const a = { endpoint: "https://a.example", token: "a", projectId: "a" };
  const b = { endpoint: "https://b.example", token: "b", projectId: "b" };
  let current = a;
  state.context.mockImplementation(async () => current);
  state.getConfig.mockResolvedValue({ code: 0, data: "a: original" });
  let finish!: (value: { code: number }) => void;
  state.update.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ code: 409, message: "PROJECT_CHANGED" });
  render(<ProjectPage />);
  const editor = await screen.findByLabelText("config");
  fireEvent.change(editor, { target: { value: "a: draft" } });
  fireEvent.click(screen.getByRole("button", { name: "save" }));
  await waitFor(() => expect(finish).toBeTypeOf("function"));
  current = b;
  finish({ code: 0 });
  await waitFor(() => expect((screen.getByRole("button", { name: "save" }) as HTMLButtonElement).disabled).toBe(false));
  expect(state.context).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "save" }));
  await waitFor(() => expect(state.update).toHaveBeenCalledTimes(2));
  expect(state.update).toHaveBeenLastCalledWith("a: draft", { endpoint: a.endpoint, projectId: a.projectId });
});
