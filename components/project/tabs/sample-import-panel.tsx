"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type {
  BlobImport,
  FactTime,
  MaintenanceStatus,
  Operation,
  QueriedFacts,
} from "@jianify/memoia";
import { AlertTriangle, Plus, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { z } from "zod";
import {
  deleteUserByUid,
  getProjectUserMemories,
  getProjectUsers,
  type UserEvent,
  type UserMemoryScope,
  type UserProfile,
} from "@/api/models/memobase";
import {
  createMemoiaUser,
  flushUserBlob,
  flushUserMaintenance,
  getOperation,
  importUserBlob,
  listUsageEvents,
  queryUserFacts,
  retryOperation,
  USAGE_EVENTS_PAGE_SIZE,
} from "@/api/models/memoia";
import { CopyButton } from "@/components/copy-button";
import { MaintenanceNotice } from "@/components/maintenance-status";
import {
  todayUtcDate,
  UsageEventsTable,
  type UsageEventItem,
} from "@/components/project/usage-events-section";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import type { Project } from "@/types";

type MessageRole = BlobImport["messages"][number]["role"];
type ReasoningEffort = NonNullable<BlobImport["maintenance_reasoning_effort"]> | "";

interface EditableMessage {
  key: string;
  message_id: string;
  role: MessageRole;
  content: string;
  occurred_at: string;
  time_zone: string;
  visual_description: string;
}

interface OperationTracker {
  key: string | null;
  operation: Operation | null;
  unknown: boolean;
  polling: boolean;
  timedOut: boolean;
  startedAt: number | null;
  finishedAt: number | null;
}

interface LoadedMemories {
  profiles: UserProfile[];
  events: UserEvent[];
  maintenance: MaintenanceStatus;
}

interface SessionUser {
  scope: UserMemoryScope;
  writeVersion: number;
  usageVersion: number;
}

interface UsagePage {
  date: string;
  userId: string;
  events: UsageEventItem[];
  nextCursor: string | null;
}

const EMPTY_TRACKER: OperationTracker = {
  key: null,
  operation: null,
  unknown: false,
  polling: false,
  timedOut: false,
  startedAt: null,
  finishedAt: null,
};

const ROLES: readonly MessageRole[] = ["user", "assistant", "system", "tool"];
const EFFORTS: readonly NonNullable<BlobImport["maintenance_reasoning_effort"]>[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];
const userIdSchema = z.string().uuid();
const DEFAULT_TIME_ZONE = "Asia/Shanghai";
const POLL_INTERVAL_MS = 2_000;
const POLL_TIMEOUT_MS = 360_000;
const SELECT_CLASS = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm shadow-xs";

function createDefaultSourceId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const suffix = crypto.randomUUID().slice(0, 6);
  return `accept:${stamp}-${suffix}`;
}

function createMessageRow(index: number, role: MessageRole = "user"): EditableMessage {
  return {
    key: crypto.randomUUID(),
    message_id: `msg-${index}`,
    role,
    content: "",
    occurred_at: new Date().toISOString(),
    time_zone: DEFAULT_TIME_ZONE,
    visual_description: "",
  };
}

function toSourceMessage(row: EditableMessage): BlobImport["messages"][number] {
  const tz = row.time_zone.trim();
  return {
    message_id: row.message_id,
    role: row.role,
    content: row.content,
    occurred_at: row.occurred_at.trim(),
    ...(tz ? { time_zone: tz } : {}),
    ...(row.visual_description ? { visual_description: row.visual_description } : {}),
  };
}

function serializeSample(
  sourceId: string,
  rows: EditableMessage[],
  effort: ReasoningEffort,
  metadata: Record<string, unknown> | undefined
): string {
  const payload: Record<string, unknown> = {
    source_id: sourceId,
    messages: rows.map(toSourceMessage),
  };
  if (effort) payload.maintenance_reasoning_effort = effort;
  if (metadata !== undefined) payload.metadata = metadata;
  return JSON.stringify(payload, null, 2);
}

function parseJsonPayload(
  raw: string,
  fallbackSourceId: string,
  fallbackEffort: ReasoningEffort,
  fallbackMetadata: Record<string, unknown> | undefined
):
  | {
      ok: true;
      sourceId: string;
      rows: EditableMessage[];
      effort: ReasoningEffort;
      metadata: Record<string, unknown> | undefined;
    }
  | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "Syntax error" };
  }

  let sourceId = fallbackSourceId;
  let effort: ReasoningEffort = fallbackEffort;
  let metadata = fallbackMetadata;
  let list: unknown;

  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    if ("source_id" in record) {
      if (typeof record.source_id !== "string") {
        return { ok: false, reason: "source_id must be a string" };
      }
      sourceId = record.source_id;
    }
    if ("maintenance_reasoning_effort" in record) {
      const value = record.maintenance_reasoning_effort;
      if (value === undefined || value === null || value === "") {
        effort = "";
      } else if (typeof value === "string" && (EFFORTS as readonly string[]).includes(value)) {
        effort = value as NonNullable<BlobImport["maintenance_reasoning_effort"]>;
      } else {
        return { ok: false, reason: "Invalid maintenance_reasoning_effort" };
      }
    }
    if ("metadata" in record) {
      if (record.metadata === undefined) {
        metadata = undefined;
      } else if (record.metadata && typeof record.metadata === "object" && !Array.isArray(record.metadata)) {
        metadata = record.metadata as Record<string, unknown>;
      } else {
        return { ok: false, reason: "metadata must be an object" };
      }
    } else {
      metadata = undefined;
    }
    list = record.messages;
  } else {
    return { ok: false, reason: "Expected an object or array" };
  }

  if (!Array.isArray(list) || list.length === 0) {
    return { ok: false, reason: "messages must be a non-empty array" };
  }

  const rows: EditableMessage[] = [];
  for (let index = 0; index < list.length; index++) {
    const item = list[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, reason: `messages[${index}] must be an object` };
    }
    const msg = item as Record<string, unknown>;
    if (typeof msg.role !== "string" || !(ROLES as readonly string[]).includes(msg.role)) {
      return { ok: false, reason: `messages[${index}].role is invalid` };
    }
    if (typeof msg.content !== "string") {
      return { ok: false, reason: `messages[${index}].content must be a string` };
    }
    if (typeof msg.occurred_at !== "string" || !msg.occurred_at.trim()) {
      return { ok: false, reason: `messages[${index}].occurred_at is required` };
    }
    const messageId = "message_id" in msg ? msg.message_id : `msg-${index + 1}`;
    if (typeof messageId !== "string" || messageId === "") {
      return { ok: false, reason: `messages[${index}].message_id must be a non-empty string` };
    }
    const timeZone =
      msg.time_zone === null || msg.time_zone === undefined
        ? ""
        : typeof msg.time_zone === "string"
          ? msg.time_zone
          : null;
    if (timeZone === null) {
      return { ok: false, reason: `messages[${index}].time_zone must be a string or null` };
    }
    const visual =
      msg.visual_description === undefined
        ? ""
        : typeof msg.visual_description === "string"
          ? msg.visual_description
          : null;
    if (visual === null || ("visual_description" in msg && visual === "")) {
      return { ok: false, reason: `messages[${index}].visual_description must be a non-empty string` };
    }
    rows.push({
      key: crypto.randomUUID(),
      message_id: messageId,
      role: msg.role as MessageRole,
      content: msg.content,
      occurred_at: msg.occurred_at,
      time_zone: timeZone,
      visual_description: visual,
    });
  }

  return { ok: true, sourceId, rows, effort, metadata };
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, "0")}s` : `${seconds}s`;
}

function formatFactTime(factTime: FactTime | null | undefined, unknownLabel: string): string {
  if (!factTime) return unknownLabel;
  return `${factTime.start || "—"} / ${factTime.end || "—"} · ${factTime.precision}`;
}

function statusBadgeVariant(status: Operation["status"]): "default" | "secondary" | "destructive" | "outline" {
  if (status === "completed") return "default";
  if (status === "failed") return "destructive";
  if (status === "processing") return "secondary";
  return "outline";
}

function OperationStatusCard({
  tracker,
  now,
  busy,
  onQuery,
  onStop,
  onRetry,
  onAbandon,
}: {
  tracker: OperationTracker;
  now: number;
  busy: boolean;
  onQuery: () => void;
  onStop: () => void;
  onRetry: () => void;
  onAbandon: () => void;
}) {
  const t = useTranslations("sampleImport");
  if (!tracker.operation && !tracker.key) return null;
  const op = tracker.operation;
  const elapsedMs =
    tracker.startedAt !== null ? (tracker.finishedAt ?? now) - tracker.startedAt : null;
  const result = op?.result;
  const factCount = result && "fact_ids" in result ? (result.fact_ids?.length ?? 0) : 0;
  const blobCount = result && "blob_ids" in result ? result.blob_ids.length : op?.blob_id ? 1 : 0;

  return (
    <div className="space-y-2 rounded-md border bg-muted/20 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        {op?.kind ? <Badge variant="outline">{op.kind}</Badge> : null}
        {op ? <Badge variant={statusBadgeVariant(op.status)}>{op.status}</Badge> : null}
        {tracker.polling ? (
          <span className="text-muted-foreground">{t("polling")}</span>
        ) : null}
        {elapsedMs !== null ? (
          <span className="font-mono text-muted-foreground tabular-nums">
            {t("elapsed", { value: formatElapsed(elapsedMs) })}
          </span>
        ) : null}
      </div>
      {op ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono">
          <span className="inline-flex items-center gap-1 break-all">
            {t("operationId")}: {op.operation_id}
            <CopyButton textToCopy={op.operation_id} />
          </span>
          {op.blob_id ? (
            <span className="break-all text-muted-foreground">
              {t("blobId")}: {op.blob_id}
            </span>
          ) : null}
        </div>
      ) : null}
      {tracker.key ? (
        <div className="break-all font-mono text-muted-foreground">
          {t("idempotencyKey")}: {tracker.key}
        </div>
      ) : null}
      {result ? (
        <p className="text-muted-foreground">
          {t("resultSummary", {
            facts: factCount,
            profiles: result.profile_ids.length,
            events: result.event_ids.length,
            blobs: blobCount,
          })}
        </p>
      ) : null}
      {op?.error ? (
        <p role="alert" className="font-mono text-destructive">
          {op.error.code}
        </p>
      ) : null}
      {tracker.unknown ? (
        <p role="alert" className="text-destructive">{t("outcomeUnknown")}</p>
      ) : null}
      {tracker.timedOut ? (
        <p role="alert" className="text-muted-foreground">{t("pollTimedOut")}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onQuery}>
          {t(tracker.unknown ? "queryOriginalKey" : "queryOperation")}
        </Button>
        {tracker.unknown ? (
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onAbandon}>
            {t("abandonKey")}
          </Button>
        ) : null}
        {tracker.polling ? (
          <Button type="button" size="sm" variant="ghost" onClick={onStop}>
            {t("stopPolling")}
          </Button>
        ) : null}
        {op?.status === "failed" && op.error?.retryable ? (
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRetry}>
            {t("retryOperation")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export default function SampleImportPanel({ project }: { project: Project }) {
  const t = useTranslations("sampleImport");
  const tUsageEvents = useTranslations("project.usage.events");
  const projectScope = useMemo(
    () => ({ endpoint: project.endpoint_url, projectId: project.project_id || "" }),
    [project.endpoint_url, project.project_id]
  );

  const [userId, setUserId] = useState("");
  const [createdUsers, setCreatedUsers] = useState<Record<string, SessionUser>>({});
  const [pendingCreateUid, setPendingCreateUid] = useState<string | null>(null);
  const [creationAction, setCreationAction] = useState<"create" | "check" | null>(null);

  const [sourceId, setSourceId] = useState(createDefaultSourceId);
  const [effort, setEffort] = useState<ReasoningEffort>("");
  const [metadata, setMetadata] = useState<Record<string, unknown> | undefined>(undefined);
  const [rows, setRows] = useState<EditableMessage[]>(() => [createMessageRow(1, "user")]);
  const nextMessageId = useRef(2);
  const [editorMode, setEditorMode] = useState<"form" | "json">("form");
  const [jsonText, setJsonText] = useState("");
  const [editorError, setEditorError] = useState<string | null>(null);

  const [staging, setStaging] = useState(false);
  const [lastAppendKey, setLastAppendKey] = useState<string | null>(null);
  const [appendUnknown, setAppendUnknown] = useState(false);
  const [stagedAppends, setStagedAppends] = useState<Operation[]>([]);

  const [flushingFact, setFlushingFact] = useState(false);
  const [factTracker, setFactTracker] = useState<OperationTracker>(EMPTY_TRACKER);
  const submittedFactIds = useRef<string[]>([]);

  const [queryingFacts, setQueryingFacts] = useState(false);
  const [filterCurrentSource, setFilterCurrentSource] = useState(false);
  const [facts, setFacts] = useState<QueriedFacts["facts"] | null>(null);

  const [flushingMaint, setFlushingMaint] = useState(false);
  const [maintTracker, setMaintTracker] = useState<OperationTracker>(EMPTY_TRACKER);
  const [readingMemories, setReadingMemories] = useState(false);
  const [memories, setMemories] = useState<LoadedMemories | null>(null);

  const [usageDate, setUsageDate] = useState(todayUtcDate);
  const [readingUsage, setReadingUsage] = useState(false);
  const [usagePage, setUsagePage] = useState<UsagePage | null>(null);
  const usageRequest = useRef<AbortController | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<UserMemoryScope | null>(null);
  const [deletingUser, setDeletingUser] = useState(false);

  const [now, setNow] = useState(() => Date.now());
  const sessionGen = useRef(0);
  const pollTokens = useRef({ fact: 0, maint: 0 });
  const timers = useRef<{ fact: ReturnType<typeof setTimeout> | null; maint: ReturnType<typeof setTimeout> | null }>({
    fact: null,
    maint: null,
  });

  const stopPolling = (slot: "fact" | "maint") => {
    pollTokens.current[slot] += 1;
    const handle = timers.current[slot];
    if (handle) {
      clearTimeout(handle);
      timers.current[slot] = null;
    }
    const setter = slot === "fact" ? setFactTracker : setMaintTracker;
    setter((prev) => (prev.polling ? { ...prev, polling: false } : prev));
  };

  const resetUsage = () => {
    usageRequest.current?.abort();
    usageRequest.current = null;
    setReadingUsage(false);
    setUsagePage(null);
  };

  const resetUserState = () => {
    sessionGen.current += 1;
    pollTokens.current.fact += 1;
    pollTokens.current.maint += 1;
    if (timers.current.fact) clearTimeout(timers.current.fact);
    if (timers.current.maint) clearTimeout(timers.current.maint);
    timers.current = { fact: null, maint: null };
    setLastAppendKey(null);
    setAppendUnknown(false);
    setStagedAppends([]);
    submittedFactIds.current = [];
    setFactTracker(EMPTY_TRACKER);
    setFacts(null);
    setMaintTracker(EMPTY_TRACKER);
    setMemories(null);
    resetUsage();
  };

  useEffect(() => {
    const activeTimers = timers;
    const activeGen = sessionGen;
    const activeTokens = pollTokens;
    const activeUsage = usageRequest;
    return () => {
      activeGen.current += 1;
      activeTokens.current.fact += 1;
      activeTokens.current.maint += 1;
      if (activeTimers.current.fact) clearTimeout(activeTimers.current.fact);
      if (activeTimers.current.maint) clearTimeout(activeTimers.current.maint);
      activeUsage.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!factTracker.polling && !maintTracker.polling) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(interval);
  }, [factTracker.polling, maintTracker.polling]);

  const trimmedUserId = userId.trim();
  const hasValidUser = userIdSchema.safeParse(trimmedUserId).success;
  const sessionUserFor = (scope: UserMemoryScope) => {
    const entry = createdUsers[scope.userId.toLowerCase()];
    return entry?.scope.endpoint === scope.endpoint && entry.scope.projectId === scope.projectId ? entry : undefined;
  };
  const sessionUser = hasValidUser ? sessionUserFor({ ...projectScope, userId: trimmedUserId }) : undefined;
  const needsUsage = Boolean(sessionUser && sessionUser.usageVersion < sessionUser.writeVersion);
  const operationBusy = staging || flushingFact || flushingMaint;
  const hasUnknownWrite = appendUnknown || factTracker.unknown || maintTracker.unknown;
  const userChangeBusy = creationAction !== null || deleteTarget !== null || deletingUser;
  const writeLocked = userChangeBusy || pendingCreateUid !== null;
  const userSwitchLocked = writeLocked || operationBusy || hasUnknownWrite;

  const markWrite = (scope: UserMemoryScope) => {
    if (!sessionUserFor(scope)) return;
    const id = scope.userId.toLowerCase();
    setCreatedUsers((prev) => ({
      ...prev,
      [id]: { ...prev[id], writeVersion: prev[id].writeVersion + 1 },
    }));
  };

  const requireUserScope = () => {
    if (!hasValidUser) {
      toast.error(t("invalidUserId"));
      return null;
    }
    return { ...projectScope, userId: trimmedUserId };
  };

  const startPolling = (
    slot: "fact" | "maint",
    scope: { endpoint: string; projectId: string; userId: string },
    operationId: string,
    startedAt: number
  ) => {
    const gen = sessionGen.current;
    const token = ++pollTokens.current[slot];
    const setter = slot === "fact" ? setFactTracker : setMaintTracker;
    const deadline = Date.now() + POLL_TIMEOUT_MS;

    const tick = async () => {
      if (sessionGen.current !== gen || pollTokens.current[slot] !== token) return;
      if (Date.now() >= deadline) {
        stopPolling(slot);
        setter((prev) => ({ ...prev, timedOut: true }));
        return;
      }
      try {
        const res = await getOperation(scope, null, operationId);
        if (sessionGen.current !== gen || pollTokens.current[slot] !== token) return;
        if ([401, 403, 409, 410].includes(res.code)) {
          stopPolling(slot);
          toast.error(res.message || t("requestFailed"));
          return;
        }
        if (res.code === 0 && res.data) {
          const op = res.data;
          if (op.status !== "processing") {
            stopPolling(slot);
            setter((prev) => ({
              ...prev,
              operation: op,
              unknown: false,
              polling: false,
              timedOut: false,
              startedAt: prev.startedAt ?? startedAt,
              finishedAt: Date.now(),
            }));
            if (op.status === "failed") {
              toast.error(op.error?.code || t("requestFailed"));
            }
            return;
          }
          setter((prev) => ({ ...prev, operation: op, unknown: false }));
        }
      } catch {
        // Transient poll failure keeps waiting until deadline or user stops polling.
      }
      if (sessionGen.current !== gen || pollTokens.current[slot] !== token) return;
      timers.current[slot] = setTimeout(() => void tick(), POLL_INTERVAL_MS);
    };

    if (timers.current[slot]) clearTimeout(timers.current[slot]);
    timers.current[slot] = setTimeout(() => void tick(), POLL_INTERVAL_MS);
  };

  const selectCreatedUser = (id: string) => {
    const scope = { ...projectScope, userId: id };
    resetUserState();
    setPendingCreateUid(null);
    setUserId(id);
    setCreatedUsers((prev) => ({
      ...prev,
      [id.toLowerCase()]: { scope, writeVersion: 0, usageVersion: 0 },
    }));
    toast.success(t("userCreated"));
  };

  const handleCreateUser = async () => {
    if (userSwitchLocked) return;
    const proposedId = crypto.randomUUID();
    setPendingCreateUid(proposedId);
    setCreationAction("create");
    const gen = sessionGen.current;
    try {
      const res = await createMemoiaUser(projectScope, { id: proposedId });
      if (sessionGen.current !== gen) return;
      if (res.code !== 0) {
        if (res.message !== "OUTCOME_UNKNOWN") setPendingCreateUid(null);
        toast.error(res.message || t("requestFailed"));
        return;
      }
      if (res.data?.id.toLowerCase() === proposedId) {
        selectCreatedUser(proposedId);
      } else {
        toast.error(t("outcomeUnknown"));
      }
    } catch {
      if (sessionGen.current === gen) toast.error(t("outcomeUnknown"));
    } finally {
      setCreationAction(null);
    }
  };

  const handleCheckCreatedUser = async () => {
    if (!pendingCreateUid || userChangeBusy) return;
    const gen = sessionGen.current;
    setCreationAction("check");
    try {
      const res = await getProjectUsers(projectScope, pendingCreateUid, "updated_at", true, 1, 0);
      if (sessionGen.current !== gen) return;
      if (res.code !== 0 || !res.data) {
        toast.error(res.message || t("requestFailed"));
      } else if (res.data.users.some((user) => user.id.toLowerCase() === pendingCreateUid && user.project_id === projectScope.projectId)) {
        selectCreatedUser(pendingCreateUid);
      } else {
        toast.error(t("pendingUserNotFound"));
      }
    } catch {
      if (sessionGen.current === gen) toast.error(t("requestFailed"));
    } finally {
      setCreationAction(null);
    }
  };

  const switchMode = (nextMode: "form" | "json") => {
    if (nextMode === editorMode) return;
    if (nextMode === "json") {
      setJsonText(serializeSample(sourceId, rows, effort, metadata));
      setEditorError(null);
      setEditorMode("json");
      return;
    }
    const parsed = parseJsonPayload(jsonText, sourceId, effort, metadata);
    if (!parsed.ok) {
      setEditorError(t("invalidJson", { reason: parsed.reason }));
      return;
    }
    setSourceId(parsed.sourceId);
    setRows(parsed.rows);
    setEffort(parsed.effort);
    setMetadata(parsed.metadata);
    setEditorError(null);
    setEditorMode("form");
  };

  const buildImportInput = (): Omit<BlobImport, "idempotency_key"> | null => {
    let activeSourceId = sourceId;
    let activeRows = rows;
    let activeEffort = effort;
    let activeMetadata = metadata;

    if (editorMode === "json") {
      const parsed = parseJsonPayload(jsonText, sourceId, effort, metadata);
      if (!parsed.ok) {
        setEditorError(t("invalidJson", { reason: parsed.reason }));
        return null;
      }
      activeSourceId = parsed.sourceId;
      activeRows = parsed.rows;
      activeEffort = parsed.effort;
      activeMetadata = parsed.metadata;
      setSourceId(activeSourceId);
      setEffort(activeEffort);
      setMetadata(activeMetadata);
    }

    const cleanSourceId = activeSourceId.trim();
    if (!cleanSourceId || cleanSourceId.length > 255 || cleanSourceId.includes("/")) {
      setEditorError(t("invalidSourceId"));
      return null;
    }
    const messages = activeRows.map(toSourceMessage);
    if (!messages.length || messages.some((msg) => !msg.message_id || !msg.occurred_at)) {
      setEditorError(t("invalidSample"));
      return null;
    }
    setEditorError(null);
    return {
      source_id: cleanSourceId,
      messages,
      ...(activeEffort ? { maintenance_reasoning_effort: activeEffort } : {}),
      ...(activeMetadata !== undefined ? { metadata: activeMetadata } : {}),
    };
  };

  const recordStagedOperation = (operation: Operation) => {
    if (operation.status !== "staged") return;
    setStagedAppends((prev) =>
      prev.some((item) => item.operation_id === operation.operation_id)
        ? prev.map((item) => (item.operation_id === operation.operation_id ? operation : item))
        : [...prev, operation]
    );
  };

  const handleStage = async () => {
    if (writeLocked || staging || appendUnknown) return;
    const scope = requireUserScope();
    if (!scope) return;
    const base = buildImportInput();
    if (!base) return;
    const key = `accept:append:${crypto.randomUUID()}`;
    const gen = sessionGen.current;
    setStaging(true);
    setLastAppendKey(key);
    markWrite(scope);
    try {
      const res = await importUserBlob(scope, { ...base, idempotency_key: key });
      if (sessionGen.current !== gen) return;
      if (res.code !== 0 || !res.data) {
        if (res.message === "OUTCOME_UNKNOWN") setAppendUnknown(true);
        toast.error(res.message || t("requestFailed"));
        return;
      }
      recordStagedOperation(res.data);
      toast.success(t("stagedSuccess"));
    } catch {
      if (sessionGen.current === gen) setAppendUnknown(true);
      toast.error(t("outcomeUnknown"));
    } finally {
      setStaging(false);
    }
  };

  const handleQueryAppend = async () => {
    const scope = requireUserScope();
    if (!scope || !lastAppendKey || staging || writeLocked) return;
    const gen = sessionGen.current;
    setStaging(true);
    try {
      const res = await getOperation(scope, lastAppendKey);
      if (sessionGen.current !== gen) return;
      if (res.code !== 0 || !res.data) {
        toast.error(res.message || t("requestFailed"));
        return;
      }
      setAppendUnknown(false);
      recordStagedOperation(res.data);
    } catch {
      toast.error(t("requestFailed"));
    } finally {
      setStaging(false);
    }
  };

  const targetBlobId = stagedAppends.at(-1)?.blob_id ?? null;
  const targetAppendIds = targetBlobId
    ? stagedAppends
        .filter((item) => item.blob_id === targetBlobId)
        .map((item) => item.operation_id)
    : [];
  const hasMultipleBlobs =
    targetBlobId !== null && stagedAppends.some((item) => item.blob_id !== targetBlobId);

  const consumeSubmittedAppends = () => {
    const submittedIds = new Set(submittedFactIds.current);
    submittedFactIds.current = [];
    setStagedAppends((prev) => prev.filter((item) => !submittedIds.has(item.operation_id)));
  };

  const handleFlushFact = async () => {
    if (writeLocked || flushingFact || factTracker.unknown) return;
    const scope = requireUserScope();
    if (!scope) return;
    if (!targetBlobId || !targetAppendIds.length) {
      toast.error(t("noStagedAppends"));
      return;
    }
    const key = `accept:fact:${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const gen = sessionGen.current;
    const submittedIds = targetAppendIds;
    submittedFactIds.current = submittedIds;
    stopPolling("fact");
    setFlushingFact(true);
    markWrite(scope);
    setFactTracker({
      key,
      operation: null,
      unknown: false,
      polling: false,
      timedOut: false,
      startedAt,
      finishedAt: null,
    });
    try {
      const res = await flushUserBlob(scope, {
        blob_id: targetBlobId,
        idempotency_key: key,
        append_operation_ids: submittedIds,
      });
      if (sessionGen.current !== gen) return;
      if (res.code !== 0 || !res.data) {
        if (res.message !== "OUTCOME_UNKNOWN") submittedFactIds.current = [];
        setFactTracker((prev) => ({
          ...prev,
          unknown: res.message === "OUTCOME_UNKNOWN",
          finishedAt: res.message === "OUTCOME_UNKNOWN" ? null : Date.now(),
        }));
        toast.error(res.message || t("requestFailed"));
        return;
      }
      consumeSubmittedAppends();
      const op = res.data;
      const shouldPoll = op.status === "processing";
      setFactTracker({
        key,
        operation: op,
        unknown: false,
        polling: shouldPoll,
        timedOut: false,
        startedAt,
        finishedAt: shouldPoll ? null : Date.now(),
      });
      toast.success(t("flushFactStarted"));
      if (shouldPoll) startPolling("fact", scope, op.operation_id, startedAt);
    } catch {
      if (sessionGen.current === gen) {
        setFactTracker((prev) => ({ ...prev, unknown: true }));
      }
      toast.error(t("outcomeUnknown"));
    } finally {
      setFlushingFact(false);
    }
  };

  const handleFlushMaintenance = async () => {
    if (writeLocked || flushingMaint || maintTracker.unknown) return;
    const scope = requireUserScope();
    if (!scope) return;
    const key = `accept:maint:${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const gen = sessionGen.current;
    stopPolling("maint");
    setFlushingMaint(true);
    markWrite(scope);
    setMaintTracker({
      key,
      operation: null,
      unknown: false,
      polling: false,
      timedOut: false,
      startedAt,
      finishedAt: null,
    });
    try {
      const res = await flushUserMaintenance(scope, { idempotency_key: key });
      if (sessionGen.current !== gen) return;
      if (res.code !== 0 || !res.data) {
        setMaintTracker((prev) => ({
          ...prev,
          unknown: res.message === "OUTCOME_UNKNOWN",
          finishedAt: res.message === "OUTCOME_UNKNOWN" ? null : Date.now(),
        }));
        toast.error(res.message || t("requestFailed"));
        return;
      }
      const op = res.data;
      const shouldPoll = op.status === "processing";
      setMaintTracker({
        key,
        operation: op,
        unknown: false,
        polling: shouldPoll,
        timedOut: false,
        startedAt,
        finishedAt: shouldPoll ? null : Date.now(),
      });
      toast.success(t("flushMaintenanceStarted"));
      if (shouldPoll) startPolling("maint", scope, op.operation_id, startedAt);
    } catch {
      if (sessionGen.current === gen) {
        setMaintTracker((prev) => ({ ...prev, unknown: true }));
      }
      toast.error(t("outcomeUnknown"));
    } finally {
      setFlushingMaint(false);
    }
  };

  const handleQueryTracker = async (slot: "fact" | "maint") => {
    if (writeLocked || (slot === "fact" ? flushingFact : flushingMaint)) return;
    const scope = requireUserScope();
    if (!scope) return;
    const tracker = slot === "fact" ? factTracker : maintTracker;
    const setter = slot === "fact" ? setFactTracker : setMaintTracker;
    const setBusy = slot === "fact" ? setFlushingFact : setFlushingMaint;
    if (!tracker.operation && !tracker.key) return;
    const gen = sessionGen.current;
    const token = pollTokens.current[slot];
    setBusy(true);
    try {
      const res = tracker.operation
        ? await getOperation(scope, null, tracker.operation.operation_id)
        : await getOperation(scope, tracker.key);
      if (sessionGen.current !== gen || pollTokens.current[slot] !== token) return;
      if (res.code !== 0 || !res.data) {
        toast.error(res.message || t("requestFailed"));
        return;
      }
      const op = res.data;
      if (slot === "fact" && !tracker.operation) consumeSubmittedAppends();
      stopPolling(slot);
      const shouldPoll = op.status === "processing";
      const startedAt = tracker.startedAt ?? Date.now();
      setter((prev) => ({
        ...prev,
        operation: op,
        unknown: false,
        polling: shouldPoll,
        timedOut: false,
        startedAt,
        finishedAt: shouldPoll ? null : Date.now(),
      }));
      if (shouldPoll) startPolling(slot, scope, op.operation_id, startedAt);
    } catch {
      if (sessionGen.current === gen && pollTokens.current[slot] === token) toast.error(t("requestFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleRetryTracker = async (slot: "fact" | "maint") => {
    if (writeLocked || (slot === "fact" ? flushingFact : flushingMaint)) return;
    const scope = requireUserScope();
    if (!scope) return;
    const tracker = slot === "fact" ? factTracker : maintTracker;
    const setter = slot === "fact" ? setFactTracker : setMaintTracker;
    const setBusy = slot === "fact" ? setFlushingFact : setFlushingMaint;
    if (!tracker.operation) return;
    const gen = sessionGen.current;
    const startedAt = Date.now();
    setBusy(true);
    markWrite(scope);
    try {
      const res = await retryOperation(scope, tracker.operation.operation_id);
      if (sessionGen.current !== gen) return;
      if (res.code !== 0 || !res.data) {
        toast.error(res.message || t("requestFailed"));
        return;
      }
      const op = res.data;
      const shouldPoll = op.status === "processing";
      setter((prev) => ({
        ...prev,
        operation: op,
        unknown: false,
        polling: shouldPoll,
        timedOut: false,
        startedAt,
        finishedAt: shouldPoll ? null : Date.now(),
      }));
      if (shouldPoll) startPolling(slot, scope, op.operation_id, startedAt);
    } catch {
      toast.error(t("outcomeUnknown"));
    } finally {
      setBusy(false);
    }
  };

  const abandonTracker = (slot: "fact" | "maint") => {
    if (!window.confirm(t("confirmAbandonKey"))) return;
    if (slot === "fact") {
      submittedFactIds.current = [];
      setFactTracker(EMPTY_TRACKER);
    } else {
      setMaintTracker(EMPTY_TRACKER);
    }
  };

  const handleQueryFacts = async () => {
    const scope = requireUserScope();
    if (!scope) return;
    const gen = sessionGen.current;
    const activeSource = sourceId.trim();
    setQueryingFacts(true);
    try {
      const res = await queryUserFacts(scope, {
        limit: 100,
        ...(filterCurrentSource && activeSource ? { source_ids: [activeSource] } : {}),
      });
      if (sessionGen.current !== gen) return;
      if (res.code !== 0 || !res.data) {
        toast.error(res.message || t("requestFailed"));
        return;
      }
      setFacts(res.data.facts);
    } catch {
      toast.error(t("requestFailed"));
    } finally {
      setQueryingFacts(false);
    }
  };

  const handleReadMemories = async () => {
    const scope = requireUserScope();
    if (!scope) return;
    const gen = sessionGen.current;
    setReadingMemories(true);
    try {
      const res = await getProjectUserMemories(scope);
      if (sessionGen.current !== gen) return;
      if (res.code !== 0 || !res.data) {
        toast.error(res.message || t("requestFailed"));
        return;
      }
      setMemories(res.data);
    } catch {
      toast.error(t("requestFailed"));
    } finally {
      setReadingMemories(false);
    }
  };

  const handleReadUsage = async (more = false) => {
    if (operationBusy || readingUsage || !usageDate) return;
    const scope = requireUserScope();
    if (!scope) return;
    const previous = more ? usagePage : null;
    if (more && (!previous?.nextCursor || previous.date !== usageDate || previous.userId !== scope.userId)) return;

    const date = previous?.date ?? usageDate;
    const userId = previous?.userId ?? scope.userId;
    const writeVersion = sessionUserFor(scope)?.writeVersion;
    const controller = new AbortController();
    usageRequest.current = controller;
    setReadingUsage(true);
    try {
      const res = await listUsageEvents(projectScope, {
        date,
        user_id: userId,
        limit: USAGE_EVENTS_PAGE_SIZE,
        ...(previous?.nextCursor ? { cursor: previous.nextCursor } : {}),
      }, controller.signal);
      if (controller.signal.aborted) return;
      if (res.code !== 0 || !res.data) {
        toast.error(res.message || t("requestFailed"));
        return;
      }
      setUsagePage({
        date,
        userId,
        events: [...(previous?.events ?? []), ...res.data.events],
        nextCursor: res.data.next_cursor,
      });
      if (writeVersion !== undefined) {
        const id = userId.toLowerCase();
        setCreatedUsers((prev) => {
          const entry = prev[id];
          return entry?.writeVersion === writeVersion
            ? { ...prev, [id]: { ...entry, usageVersion: writeVersion } }
            : prev;
        });
      }
    } catch {
      if (!controller.signal.aborted) toast.error(t("requestFailed"));
    } finally {
      if (usageRequest.current === controller) {
        usageRequest.current = null;
        setReadingUsage(false);
      }
    }
  };

  const canDelete = (scope: UserMemoryScope) => {
    const entry = sessionUserFor(scope);
    return entry && entry.usageVersion === entry.writeVersion &&
      scope.endpoint === projectScope.endpoint && scope.projectId === projectScope.projectId &&
      !creationAction && !pendingCreateUid && !deletingUser && !operationBusy && !hasUnknownWrite;
  };

  const handleOpenDelete = () => {
    if (deleteTarget || !hasValidUser || !sessionUser || needsUsage) return;
    if (canDelete(sessionUser.scope)) setDeleteTarget({ ...sessionUser.scope });
  };

  const handleDeleteUser = async () => {
    const scope = deleteTarget;
    if (!scope || !canDelete(scope)) return;
    setDeletingUser(true);
    try {
      const res = await deleteUserByUid(scope);
      if (res.code !== 0) {
        toast.error(res.message || t("requestFailed"));
        return;
      }
      setCreatedUsers((prev) => {
        const remaining = { ...prev };
        delete remaining[scope.userId.toLowerCase()];
        return remaining;
      });
      setUserId("");
      resetUserState();
      setDeleteTarget(null);
      toast.success(t("deleteSuccess"));
    } catch {
      toast.error(t("outcomeUnknown"));
    } finally {
      setDeletingUser(false);
    }
  };

  const updateRow = (key: string, patch: Partial<EditableMessage>) => {
    setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };

  const addMessage = () => {
    let index = nextMessageId.current++;
    while (rows.some((row) => row.message_id === `msg-${index}`)) index = nextMessageId.current++;
    const row = createMessageRow(index, rows.at(-1)?.role === "user" ? "assistant" : "user");
    setRows((prev) => [...prev, row]);
  };

  return (
    <Card>
      <CardHeader className="gap-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base">{t("title")}</CardTitle>
          <Badge variant="secondary">{t("badge")}</Badge>
        </div>
        <CardDescription>{t("description")}</CardDescription>
        <p className="text-xs text-muted-foreground">{t("autoMaintenanceHint")}</p>
      </CardHeader>

      <CardContent className="space-y-6">
        {/* 1. Test user */}
        <section className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold">{t("userSection")}</h2>
            {hasValidUser ? (
              <Badge variant={sessionUser ? "secondary" : "outline"}>
                {t(sessionUser ? "sessionUserBadge" : "manualUserBadge")}
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-72 flex-1 space-y-1 text-sm">
              <span className="block text-xs text-muted-foreground">{t("userIdLabel")}</span>
              <div className="flex items-center gap-1">
                <Input
                  value={userId}
                  placeholder={t("userIdPlaceholder")}
                  disabled={userSwitchLocked}
                  onChange={(event) => {
                    if (userSwitchLocked) return;
                    setUserId(event.target.value);
                    resetUserState();
                  }}
                  className="font-mono text-xs"
                />
                {trimmedUserId ? <CopyButton textToCopy={trimmedUserId} /> : null}
              </div>
            </label>
            <Button
              type="button"
              variant="outline"
              disabled={userSwitchLocked}
              onClick={() => void handleCreateUser()}
            >
              {creationAction === "create" ? t("creatingUser") : t("createUser")}
            </Button>
          </div>
          {pendingCreateUid ? (
            <div className="space-y-2 text-xs">
              <p className="inline-flex items-center gap-1 break-all font-mono">
                {pendingCreateUid} <CopyButton textToCopy={pendingCreateUid} />
              </p>
              {creationAction !== "create" ? (
                <>
                  <p role="alert" className="text-destructive">{t("createUnknown")}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={userChangeBusy}
                      onClick={() => void handleCheckCreatedUser()}
                    >
                      {t("checkCreatedUser")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={userChangeBusy}
                      onClick={() => {
                        if (!userChangeBusy && window.confirm(t("confirmAbandonCreate"))) setPendingCreateUid(null);
                      }}
                    >
                      {t("abandonCreate")}
                    </Button>
                  </div>
                </>
              ) : null}
            </div>
          ) : null}
        </section>

        <Separator />

        {/* 2. Sample messages */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{t("editorSection")}</h2>
            <div className="inline-flex rounded-md border p-0.5" role="group" aria-label={t("editorSection")}>
              <Button
                type="button"
                size="sm"
                variant={editorMode === "form" ? "secondary" : "ghost"}
                onClick={() => switchMode("form")}
              >
                {t("modeForm")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={editorMode === "json" ? "secondary" : "ghost"}
                onClick={() => switchMode("json")}
              >
                {t("modeJson")}
              </Button>
            </div>
          </div>

          {editorMode === "form" ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-sm">
                  <span className="block text-xs text-muted-foreground">{t("sourceIdLabel")}</span>
                  <div className="flex gap-1.5">
                    <Input
                      value={sourceId}
                      onChange={(event) => setSourceId(event.target.value)}
                      className="font-mono text-xs"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setSourceId(createDefaultSourceId())}
                      title={t("newSourceId")}
                    >
                      <RefreshCw className="size-3.5" />
                      <span className="sr-only">{t("newSourceId")}</span>
                    </Button>
                  </div>
                </label>
                <label className="space-y-1 text-sm">
                  <span className="block text-xs text-muted-foreground">{t("effortLabel")}</span>
                  <select
                    className={SELECT_CLASS}
                    value={effort}
                    onChange={(event) => setEffort(event.target.value as ReasoningEffort)}
                  >
                    <option value="">{t("effortDefault")}</option>
                    {EFFORTS.map((value) => (
                      <option key={value} value={value}>{value}</option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="space-y-3">
                {rows.map((row, index) => (
                  <div key={row.key} className="space-y-2.5 rounded-md border p-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        {t("messageRow", { number: index + 1 })}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={rows.length <= 1}
                        onClick={() => setRows((prev) => prev.filter((item) => item.key !== row.key))}
                      >
                        <Trash2 className="size-3.5" />
                        {t("removeMessage")}
                      </Button>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-4">
                      <label className="space-y-1 text-xs">
                        <span className="block text-muted-foreground">{t("roleLabel")}</span>
                        <select
                          className={SELECT_CLASS}
                          value={row.role}
                          onChange={(event) =>
                            updateRow(row.key, { role: event.target.value as MessageRole })
                          }
                        >
                          {ROLES.map((role) => (
                            <option key={role} value={role}>{role}</option>
                          ))}
                        </select>
                      </label>
                      <label className="space-y-1 text-xs">
                        <span className="block text-muted-foreground">{t("messageIdLabel")}</span>
                        <Input
                          value={row.message_id}
                          onChange={(event) => updateRow(row.key, { message_id: event.target.value })}
                          className="font-mono text-xs"
                        />
                      </label>
                      <label className="space-y-1 text-xs">
                        <span className="block text-muted-foreground">{t("occurredAtLabel")}</span>
                        <Input
                          value={row.occurred_at}
                          onChange={(event) => updateRow(row.key, { occurred_at: event.target.value })}
                          className="font-mono text-xs"
                        />
                      </label>
                      <label className="space-y-1 text-xs">
                        <span className="block text-muted-foreground">{t("timeZoneLabel")}</span>
                        <Input
                          value={row.time_zone}
                          onChange={(event) => updateRow(row.key, { time_zone: event.target.value })}
                          className="font-mono text-xs"
                        />
                      </label>
                    </div>
                    <label className="block space-y-1 text-xs">
                      <span className="block text-muted-foreground">{t("contentLabel")}</span>
                      <Textarea
                        value={row.content}
                        placeholder={t("contentPlaceholder")}
                        onChange={(event) => updateRow(row.key, { content: event.target.value })}
                      />
                    </label>
                    <label className="block space-y-1 text-xs">
                      <span className="block text-muted-foreground">{t("visualDescriptionLabel")}</span>
                      <Input
                        value={row.visual_description}
                        onChange={(event) =>
                          updateRow(row.key, { visual_description: event.target.value })
                        }
                        className="text-xs"
                      />
                    </label>
                  </div>
                ))}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={addMessage}
              >
                <Plus className="size-3.5" />
                {t("addMessage")}
              </Button>
            </>
          ) : (
            <div className="space-y-1.5">
              <label className="block space-y-1.5 text-sm">
                <span className="block text-xs text-muted-foreground">{t("jsonLabel")}</span>
                <Textarea
                  rows={10}
                  value={jsonText}
                  onChange={(event) => {
                    setJsonText(event.target.value);
                    if (editorError) setEditorError(null);
                  }}
                  className="min-h-48 font-mono text-xs"
                />
              </label>
              <p className="text-xs text-muted-foreground">{t("jsonHint")}</p>
            </div>
          )}

          {editorError ? (
            <p role="alert" className="text-xs text-destructive">{editorError}</p>
          ) : null}
        </section>

        <Separator />

        {/* 3. Stage & flush */}
        <section className="space-y-3">
          <h2 className="text-sm font-semibold">{t("pipelineSection")}</h2>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              disabled={!hasValidUser || writeLocked || staging || appendUnknown}
              onClick={() => void handleStage()}
            >
              {staging ? t("staging") : t("stageButton")}
            </Button>
            {lastAppendKey && appendUnknown ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={!hasValidUser || writeLocked || staging}
                  onClick={() => void handleQueryAppend()}
                >
                  {t("queryOriginalKey")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={writeLocked || staging}
                  onClick={() => {
                    if (window.confirm(t("confirmAbandonKey"))) {
                      setLastAppendKey(null);
                      setAppendUnknown(false);
                    }
                  }}
                >
                  {t("abandonKey")}
                </Button>
              </>
            ) : null}
            <Button
              type="button"
              variant="secondary"
              disabled={!hasValidUser || writeLocked || !targetAppendIds.length || flushingFact || factTracker.unknown}
              onClick={() => void handleFlushFact()}
            >
              {flushingFact ? t("flushingFact") : t("flushFactButton")}
            </Button>
          </div>

          {appendUnknown && lastAppendKey ? (
            <div className="space-y-1 rounded-md border border-destructive/40 p-2.5 text-xs">
              <p role="alert" className="text-destructive">{t("outcomeUnknown")}</p>
              <code className="block break-all text-muted-foreground">
                {t("idempotencyKey")}: {lastAppendKey}
              </code>
            </div>
          ) : null}

          {stagedAppends.length > 0 ? (
            <div className="space-y-1.5 rounded-md border p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">
                  {t("stagedList", { count: stagedAppends.length })}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setStagedAppends([])}
                >
                  {t("clearStaged")}
                </Button>
              </div>
              {hasMultipleBlobs && targetBlobId ? (
                <p className="text-muted-foreground">
                  {t("blobMismatch", { blobId: targetBlobId })}
                </p>
              ) : null}
              <ul className="space-y-1 font-mono">
                {stagedAppends.map((item) => (
                  <li key={item.operation_id} className="flex flex-wrap items-center gap-2 break-all">
                    <Badge variant={statusBadgeVariant(item.status)}>{item.status}</Badge>
                    <span>{t("operationId")}: {item.operation_id}</span>
                    {item.blob_id ? (
                      <span className="text-muted-foreground">{t("blobId")}: {item.blob_id}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <OperationStatusCard
            tracker={factTracker}
            now={now}
            busy={writeLocked || flushingFact}
            onQuery={() => void handleQueryTracker("fact")}
            onStop={() => stopPolling("fact")}
            onRetry={() => void handleRetryTracker("fact")}
            onAbandon={() => abandonTracker("fact")}
          />
        </section>

        <Separator />

        {/* 4. Extracted facts */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{t("factsSection")}</h2>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={filterCurrentSource}
                  onChange={(event) => setFilterCurrentSource(event.target.checked)}
                />
                {t("filterCurrentSource")}
              </label>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!hasValidUser || queryingFacts}
                onClick={() => void handleQueryFacts()}
              >
                {t("queryFacts")}
              </Button>
            </div>
          </div>
          {facts !== null ? (
            facts.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("factsEmpty")}</p>
            ) : (
              <div className="space-y-2">
                {facts.map((fact) => (
                  <div key={fact.id} className="space-y-1 rounded-md border p-3 text-sm">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <p className="break-words">{fact.content}</p>
                      <Badge variant="secondary">{fact.evidence.certainty}</Badge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {t("subject")}: {fact.evidence.subject || "—"} · {t("reporter")}:{" "}
                      {fact.evidence.reporter || "—"} · {t("factTime")}:{" "}
                      {formatFactTime(fact.evidence.fact_time, t("unknownTime"))}
                    </p>
                    {fact.evidence.fact_time?.evidence.length ? (
                      <p className="font-mono text-xs text-muted-foreground">
                        {fact.evidence.fact_time.evidence
                          .map((item) => `${item.message_id}: "${item.expression}"`)
                          .join(" · ")}
                      </p>
                    ) : null}
                    <p className="break-all font-mono text-xs text-muted-foreground">
                      {fact.id} · {fact.source_id}
                    </p>
                  </div>
                ))}
              </div>
            )
          ) : null}
        </section>

        <Separator />

        {/* 5. Maintenance & memories */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{t("maintenanceSection")}</h2>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!hasValidUser || writeLocked || flushingMaint || maintTracker.unknown}
                onClick={() => void handleFlushMaintenance()}
              >
                {t("flushMaintenance")}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!hasValidUser || readingMemories}
                onClick={() => void handleReadMemories()}
              >
                {t("readMemories")}
              </Button>
            </div>
          </div>

          <OperationStatusCard
            tracker={maintTracker}
            now={now}
            busy={writeLocked || flushingMaint}
            onQuery={() => void handleQueryTracker("maint")}
            onStop={() => stopPolling("maint")}
            onRetry={() => void handleRetryTracker("maint")}
            onAbandon={() => abandonTracker("maint")}
          />

          {memories ? (
            <div className="space-y-3">
              <MaintenanceNotice state={memories.maintenance} />
              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-2 rounded-md border p-3 text-sm">
                  <h3 className="text-xs font-semibold text-muted-foreground">
                    {t("profilesCount", { count: memories.profiles.length })}
                  </h3>
                  {memories.profiles.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t("noProfiles")}</p>
                  ) : (
                    memories.profiles.map((profile) => (
                      <div key={profile.id} className="space-y-0.5 border-t pt-2 first:border-t-0 first:pt-0">
                        <p className="text-xs font-medium text-muted-foreground">
                          {profile.topic} / {profile.sub_topic}
                        </p>
                        <p className="break-words text-sm">{profile.content}</p>
                      </div>
                    ))
                  )}
                </div>
                <div className="space-y-2 rounded-md border p-3 text-sm">
                  <h3 className="text-xs font-semibold text-muted-foreground">
                    {t("eventsCount", { count: memories.events.length })}
                  </h3>
                  {memories.events.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t("noEvents")}</p>
                  ) : (
                    memories.events.map((event) => (
                      <div key={event.id} className="space-y-0.5 border-t pt-2 first:border-t-0 first:pt-0">
                        {event.event_data.title ? (
                          <p className="text-xs font-medium">{event.event_data.title}</p>
                        ) : null}
                        {event.event_data.event_time || event.event_data.location ? (
                          <p className="text-xs text-muted-foreground">
                            {[event.event_data.event_time, event.event_data.location]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                        ) : null}
                        <p className="break-words text-sm">
                          {event.event_data.content || event.event_data.summary || "—"}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          ) : null}
        </section>

        <Separator />

        {/* 6. Usage events */}
        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{t("usageSection")}</h2>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="date"
                aria-label={t("usageSection")}
                value={usageDate}
                onChange={(event) => {
                  setUsageDate(event.target.value);
                  resetUsage();
                }}
                className="h-8 w-36 text-xs"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!hasValidUser || !usageDate || readingUsage || operationBusy}
                onClick={() => void handleReadUsage()}
              >
                {t("readUsage")}
              </Button>
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{tUsageEvents("description")}</p>
          {usagePage === null ? (
            <p className="text-xs text-muted-foreground">{t("usageNotLoaded")}</p>
          ) : (
            <>
              <UsageEventsTable events={usagePage.events} showUserId={false} />
              {usagePage.nextCursor ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={readingUsage || operationBusy}
                  onClick={() => void handleReadUsage(true)}
                >
                  {tUsageEvents("loadMore")}
                </Button>
              ) : null}
            </>
          )}
        </section>

        <Separator />

        {/* 7. Cleanup */}
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/5 p-3">
          <div className="flex min-w-0 flex-1 items-start gap-2 text-xs">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" />
            <div className="space-y-0.5">
              <p className="font-semibold text-destructive">{t("cleanupSection")}</p>
              <p className="text-foreground/90">{t("deleteWarning")}</p>
              {hasValidUser && !sessionUser ? (
                <p className="text-muted-foreground">{t("deleteManualWarning")}</p>
              ) : null}
              {needsUsage ? (
                <p className="text-muted-foreground">{t("deleteUsageReminder")}</p>
              ) : null}
            </div>
          </div>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={Boolean(deleteTarget || !sessionUser || !canDelete(sessionUser.scope))}
            onClick={handleOpenDelete}
          >
            {deletingUser ? t("deletingUser") : t("deleteUser")}
          </Button>
        </section>
      </CardContent>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deletingUser) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("deleteConfirmDescription")}</AlertDialogDescription>
          </AlertDialogHeader>
          <code className="block break-all rounded bg-muted px-2 py-1.5 text-xs">{deleteTarget?.userId}</code>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletingUser}>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={!deleteTarget || !canDelete(deleteTarget)}
              onClick={(event) => {
                event.preventDefault();
                void handleDeleteUser();
              }}
            >
              {deletingUser ? t("deletingUser") : t("confirmDelete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
