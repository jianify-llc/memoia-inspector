"use client";

import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import { useTranslations } from "next-intl";

import { AssistantRuntimeProvider } from "@assistant-ui/react";
import { useDataStreamRuntime } from "@assistant-ui/react-data-stream";

import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { AssistantSidebar } from "@/components/assistant-ui/assistant-sidebar";
import { Thread } from "@/components/assistant-ui/thread";
import { UserMemory } from "@/components/user-memory";
import SampleImportPanel from "@/components/project/tabs/sample-import-panel";

import { UserProfile, UserEvent } from "@/api/models/memobase";

import {
  getPlaygroundMemoryPart,
  manageProjectUserMemory,
  getPlaygroundImportStatus,
  getPlaygroundAppendStatus,
  insertMessages,
  sealPlaygroundAppend,
  initializePlaygroundUser,
} from "@/api/models/memobase";

import { toast } from "sonner";

import { Project } from "@/types";
import type { MaintenanceStatus } from "@jianify/memoia";
import { retainReference } from "@/lib/playground-reference-client";

export default function Playground({ project }: { project: Project }) {
  const t = useTranslations("project.playground");
  const tProject = useTranslations("project");
  const [isLoading, setIsLoading] = useState(false);
  const userId = useRef<string | null>(null);
  const memoryRefresh = useRef(0);
  const projectScope = useMemo(() => ({ endpoint: project.endpoint_url, projectId: project.project_id || "" }), [project.endpoint_url, project.project_id]);
  // 相同挂载的重复初始化共用身份；项目切换或显式新用户才分配新 ID。
  const initializationIdentity = useRef({ projectId: project.endpoint_url, id: crypto.randomUUID() });
  if (initializationIdentity.current.projectId !== project.endpoint_url) {
    initializationIdentity.current = { projectId: project.endpoint_url, id: crypto.randomUUID() };
  }
  const lastUserMessageRef = useRef<string>("");
  const lastUserRecordedAt = useRef<string>("");
  const references = useRef(new Map<string, string>());
  const mounted = useRef(true);
  const chain = useRef({ sessionId: crypto.randomUUID(), requestId: "", receipt: null as string | null, writes: Promise.resolve(),
    project: project.endpoint_url, credential: project.endpoint_token });
  if (chain.current.project !== project.endpoint_url || chain.current.credential !== project.endpoint_token) {
    references.current = new Map();
    chain.current = { sessionId: crypto.randomUUID(), requestId: "", receipt: null, writes: Promise.resolve(),
      project: project.endpoint_url, credential: project.endpoint_token };
  }
  const chainSession = chain.current;
  const referenceStore = references.current;
  const [profiles, setProfiles] = useState<UserProfile[]>([]);
  const [events, setEvents] = useState<UserEvent[]>([]);
  const [maintenance, setMaintenance] = useState<MaintenanceStatus | null>(null);
  const [ready, setReady] = useState(false);
  const [initializing, setInitializing] = useState(false);
  const [initializationFailed, setInitializationFailed] = useState(false);
  const [playgroundAvailable, setPlaygroundAvailable] = useState<boolean | null>(null);
  const chatApi = `${process.env["NEXT_PUBLIC_BASE_PATH"] || ""}/api/chat`;

  const runtime = useDataStreamRuntime({
    api: chatApi,
    sendExtraMessageFields: true,
    body: {
      endpoint: projectScope.endpoint, projectId: projectScope.projectId,
      get userId() { return userId.current; },
      get reference_tokens() { return [...referenceStore.values()]; },
      get session_id() { return chainSession.sessionId; },
      get request_id() { chainSession.requestId = crypto.randomUUID(); return chainSession.requestId; },
      get chain_receipt() { return chainSession.receipt; },
    },
    onCancel: () => { chainSession.requestId = ""; },
    onResponse: async (response) => {
      if (response.status === 409 && mounted.current && references.current === referenceStore) {
        toast.error(t("retryPreviousTurn"));
      }
      if (response.status !== 200 || !mounted.current || references.current !== referenceStore ||
        response.headers.get("x-playground-request") !== chainSession.requestId) {
        return;
      }

      const message = response.headers.get("x-last-user-message") || "";
      lastUserMessageRef.current = decodeURIComponent(message);
      lastUserRecordedAt.current = response.headers.get("x-last-user-recorded-at") || "";
      await retainReference(response, referenceStore);
    },
    onFinish: async (message) => {
      if (!mounted.current || chain.current !== chainSession || references.current !== referenceStore) return;
      if (message.role !== "assistant") return;
      const status = message.status;
      const completedAnswer = status?.type === "complete" && status.reason === "stop";
      const toolTurn = status?.type === "requires-action" && status.reason === "tool-calls";
      if (!completedAnswer && !toolTurn) return;
      const receipt = message.metadata?.unstable_annotations?.findLast(value => value && typeof value === "object" &&
        "chain_receipt" in value && "request_id" in value && value.request_id === chainSession.requestId &&
        "session_id" in value && value.session_id === chainSession.sessionId);
      if (!receipt || typeof receipt !== "object" || !("chain_receipt" in receipt) || typeof receipt.chain_receipt !== "string") return;
      // Only the current completed request may advance the page chain, including a tool-only step.
      chainSession.receipt = receipt.chain_receipt;
      if (!completedAnswer || message.content.length === 0) {
        return;
      }

      const lastContent = message.content[message.content.length - 1];
      if (lastContent.type === "text") {
        const identity = { ...projectScope, sessionId: chainSession.sessionId, chainReceipt: receipt.chain_receipt, idempotencyKey: message.id };
        const messages = [
          { role: "user" as const, content: lastUserMessageRef.current, created_at: lastUserRecordedAt.current },
          { role: "assistant" as const, content: lastContent.text, created_at: message.createdAt.toISOString() },
        ];
        // Stage every completed turn immediately; only sealing waits for the prior Fact task.
        const stage = async () => {
          let result;
          try {
            result = await insertMessages(messages, identity);
            if (result.message === "OUTCOME_UNKNOWN") result = await getPlaygroundAppendStatus(identity);
          } catch { result = await getPlaygroundAppendStatus(identity); }
          if (result.code !== 0 || !result.data) throw new Error("Playground append was not confirmed");
          return result.data;
        };
        // Attach a rejection handler immediately even when an earlier seal is still running.
        const staged = stage().then(value => ({ value }), error => ({ error }));
        const save = async (retry = false) => {
          const append = await staged;
          if (!("value" in append) && !retry) throw append.error;
          let appended;
          if ("value" in append) appended = append.value;
          else {
            const existing = await getPlaygroundAppendStatus(identity);
            if (existing.code === 0 && existing.data) appended = existing.data;
            else if (existing.code === 404) appended = await stage();
            else throw new Error("Playground append is still unknown");
          }
          let result = retry ? await getPlaygroundImportStatus(identity, appended.operation_id, true) : null;
          if (!result || (retry && result.code === 404)) {
            try {
              result = await sealPlaygroundAppend(identity, appended.operation_id);
              if (result.message === "OUTCOME_UNKNOWN") result = await getPlaygroundImportStatus(identity, appended.operation_id);
            } catch { result = await getPlaygroundImportStatus(identity, appended.operation_id); }
          }
          if (result.code !== 0 || !result.data) throw new Error("Playground memory was not confirmed");
          let operation = result.data;
          const deadline = Date.now() + 90_000;
          while (operation.status === "processing" && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 2000));
            const status = await getPlaygroundImportStatus(identity, appended.operation_id).catch(() => null);
            if (status && [401, 403, 409, 410].includes(status.code)) throw new Error("Playground identity changed");
            if (status?.code === 0 && status.data) operation = status.data;
          }
          if (operation.status === "failed") {
            if (mounted.current && chain.current === chainSession) toast.error(operation.error?.code || t("insertRecordsFailed"));
            return;
          }
          if (operation.status !== "completed") throw new Error("Playground memory is still pending");
          if (mounted.current && chain.current === chainSession) await refreshMemories();
        };
        const enqueue = (retry = false) => {
          const previous = retry ? chainSession.writes.catch(() => {}) : chainSession.writes;
          const current = previous.then(() => save(retry));
          chainSession.writes = current;
          return current.catch(() => {
            if (mounted.current && chain.current === chainSession) {
              toast.error(t("insertRecordsFailed"), { action: { label: tProject("retry"), onClick: () => void enqueue(true) } });
            }
          });
        };
        await enqueue();
      }
    },
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // The SDK's empty placeholder thread rejects actions, including cancellation.
      if (runtime.thread.getState().isRunning) runtime.thread.cancelRun();
    };
  }, [runtime]);

  const refreshMemories = useCallback(async () => {
    if (!userId.current) return;
    const scope = { ...projectScope, userId: userId.current };
    const refresh = ++memoryRefresh.current;
    // 列表完成后可再次刷新，旧一轮尚未完成的请求不能覆盖新一轮的提示或数据。
    const isCurrentRefresh = () => memoryRefresh.current === refresh && userId.current === scope.userId;
    setIsLoading(true);
    const read = async <T,>(part: "profiles" | "events" | "maintenance", update: (value: T) => void, failure?: () => void) => {
      try {
        const result = await getPlaygroundMemoryPart<T>(scope, part);
        if (result.code !== 0 || !result.data) throw new Error(result.message);
        if (isCurrentRefresh()) update(result.data);
      } catch {
        if (isCurrentRefresh()) {
          failure?.();
          toast.error(t("getRecordsFailed"));
        }
      }
    };
    const maintenanceRead = read<MaintenanceStatus>("maintenance", setMaintenance, () => setMaintenance(null));
    await Promise.all([
      read<UserProfile[]>("profiles", setProfiles),
      read<UserEvent[]>("events", setEvents),
    ]);
    if (isCurrentRefresh()) setIsLoading(false);
    await maintenanceRead;
  }, [projectScope, t]);

  const initialize = useCallback(async () => {
    setInitializing(true);
    setInitializationFailed(false);
    try {
      const result = await initializePlaygroundUser(initializationIdentity.current.id, projectScope);
      if (result.code !== 0 || !result.data) throw new Error(result.message);
      userId.current = result.data.id;
      setReady(true);
      await refreshMemories();
    } catch {
      setInitializationFailed(true);
      toast.error(t("getRecordsFailed"));
    } finally { setInitializing(false); }
  }, [projectScope, refreshMemories, t]);

  useEffect(() => {
    let active = true;
    fetch(chatApi, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return false;
        const data: { enabled?: boolean } = await response.json();
        return data.enabled === true;
      })
      .catch(() => false)
      .then((enabled) => {
        if (active) setPlaygroundAvailable(enabled);
      });
    return () => { active = false; };
  }, [chatApi]);

  useEffect(() => {
    if (playgroundAvailable) void initialize();
  }, [initialize, playgroundAvailable]);

  async function replaceUser() {
    const previousUser = userId.current;
    if (!previousUser) return;
    if (runtime.thread.getState().isRunning) runtime.thread.cancelRun();
    setReady(false);
    setInitializing(true);
    setInitializationFailed(false);
    try {
      const result = await initializePlaygroundUser(initializationIdentity.current.id, projectScope, previousUser);
      if (result.code !== 0 || !result.data) throw new Error(result.message);
      if (!mounted.current) return;
      userId.current = result.data.id;
      setProfiles([]);
      setEvents([]);
      setMaintenance(null);
      references.current = new Map();
      chain.current = { sessionId: crypto.randomUUID(), requestId: "", receipt: null, writes: Promise.resolve(),
        project: project.endpoint_url, credential: project.endpoint_token };
      runtime.thread.import({ messages: [] });
      setReady(true);
      await refreshMemories();
    } catch (error) {
      setInitializationFailed(true);
      toast.error(error instanceof Error ? error.message : t("getRecordsFailed"));
    } finally { setInitializing(false); }
  }

  const chatView = playgroundAvailable !== true ? (
    <Card>
      <CardContent role="status">
        {playgroundAvailable === null ? t("checking") : t("notConfigured")}
      </CardContent>
    </Card>
  ) : !ready ? (
    <Card>
      <CardContent role="status">
        {initializationFailed ? (
          <Button disabled={initializing} onClick={userId.current ? replaceUser : () => void initialize()}>
            {tProject("retry")}
          </Button>
        ) : (
          t("checking")
        )}
      </CardContent>
    </Card>
  ) : (
    <Card className="py-0 overflow-hidden">
      <CardContent className="px-0 space-y-4">
        <AssistantRuntimeProvider runtime={runtime}>
          <AssistantSidebar threadSlot={<Thread />}>
            <UserMemory
              isLoading={isLoading}
              setIsLoading={setIsLoading}
              events={events}
              profiles={profiles}
              maintenance={maintenance}
              onRefresh={async () => {
                await refreshMemories();
              }}
              onNewUser={() => {
                initializationIdentity.current.id = crypto.randomUUID();
                return replaceUser();
              }}
              manage={async (data) => {
                if (!userId.current) throw new Error("Playground user is not initialized");
                return manageProjectUserMemory({ ...projectScope, userId: userId.current }, data);
              }}
              canEditEvents={false}
              canAdd
              canEdit
              canDelete
            />
          </AssistantSidebar>
        </AssistantRuntimeProvider>
      </CardContent>
    </Card>
  );

  if (project.sample_import_enabled !== true) {
    return chatView;
  }

  return (
    <div className="space-y-4">
      {chatView}
      <SampleImportPanel key={JSON.stringify([project.endpoint_url, project.project_id])} project={project} />
    </div>
  );
}
