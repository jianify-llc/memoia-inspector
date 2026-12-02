import service, { Res } from "../http";
import type { Profiles, Events, Users, Usage, MaintenanceStatus, Operation } from "@jianify/memoia";
import { z } from "zod";
export type UserProfile = Profiles["profiles"][number];
export type UserEvent = Events["events"][number];
export type GetProjectUsersResponse = Users;
export type ProjectUser = Users["users"][number];
export type GetProjectUsageItemResponse = Usage["usages"][number];
// 这是编辑表单的规则，HTTP 对象由 SDK 的生成校验器负责。
export const ProfileEditor = z.object({ id: z.string(), content: z.string().min(1), topic: z.string().min(1), sub_topic: z.string().min(1) });

export type ProjectScope = { endpoint: string; projectId: string };
type PlaygroundReceipt = ProjectScope & { sessionId: string; chainReceipt: string; idempotencyKey: string };

export const insertMessages = (
  messages: {
    role: "user" | "assistant";
    content: string;
    alias?: string | undefined;
    created_at: string;
  }[], receipt: PlaygroundReceipt
): Promise<Res<Operation>> =>
  service.post("/api/memobase/insert", {
    action: "append",
    session_id: receipt.sessionId,
    chain_receipt: receipt.chainReceipt,
    idempotency_key: receipt.idempotencyKey,
    messages,
  }, scopeHeaders(receipt));

export const getPlaygroundImportStatus = (receipt: PlaygroundReceipt, operationId: string, retry = false): Promise<Res<Operation>> =>
  service.post("/api/memobase/insert", {
    action: retry ? "retry" : "status",
    session_id: receipt.sessionId,
    chain_receipt: receipt.chainReceipt,
    idempotency_key: receipt.idempotencyKey,
    append_operation_id: operationId,
  }, scopeHeaders(receipt));

export const getPlaygroundAppendStatus = (receipt: PlaygroundReceipt): Promise<Res<Operation>> =>
  service.post("/api/memobase/insert", {
    action: "append-status", session_id: receipt.sessionId,
    chain_receipt: receipt.chainReceipt, idempotency_key: receipt.idempotencyKey,
  }, scopeHeaders(receipt));

export const sealPlaygroundAppend = (receipt: PlaygroundReceipt, operationId: string): Promise<Res<Operation>> =>
  service.post("/api/memobase/insert", {
    action: "seal", session_id: receipt.sessionId, chain_receipt: receipt.chainReceipt,
    idempotency_key: receipt.idempotencyKey, append_operation_id: operationId,
  }, scopeHeaders(receipt));

/** 同项目的标签页共享身份 Cookie。初始化和重置都持锁到新身份确认。 */
export const initializePlaygroundUser = async (id: string, scope: ProjectScope, replaceUserId?: string): Promise<Res<{ id: string }>> => {
  const headers = scopeHeaders(scope);
  const prepare = () => service.post<Res<{ id: string }>>("/api/memobase/user", { action: "prepare", id }, headers);
  return navigator.locks.request(`inspector-playground:${JSON.stringify([scope.endpoint, scope.projectId])}`, async () => {
    let prepared = await prepare();
    // 排队期间另一页可能已经完成重置，此时直接采用 Cookie 中的新身份。
    if (replaceUserId && prepared.code === 0 && prepared.data?.id === replaceUserId) {
      const removed = await service.delete<Res<null>>("/api/memobase/user", undefined, { ...headers, "x-memoia-user": replaceUserId });
      if (removed.code !== 0) return { ...removed, data: null };
      prepared = await prepare();
    }
    if (prepared.code !== 0) return prepared;
    if (!prepared.data) return { code: 502, data: null, message: "INVALID_RESPONSE" };
    return service.post<Res<{ id: string }>>("/api/memobase/user", { action: "initialize", id: prepared.data.id }, headers);
  });
};

export const deleteUserByUid = (scope: UserMemoryScope): Promise<Res<null>> =>
  service.delete(`/api/memobase/user/${encodeURIComponent(scope.userId)}`, undefined, scopeHeaders(scope));

export const getProjectUsers = (scope: { endpoint: string; projectId: string }, search: string, order_by: string, order_desc: boolean, limit: number, offset: number, signal?: AbortSignal) => {
  return service.get<Res<GetProjectUsersResponse>>(`/api/memobase/user`, { search, order_by, order_desc, limit, offset }, { "x-memoia-endpoint": scope.endpoint, "x-memoia-project": scope.projectId }, signal);
}

export const getProjectUsage = (scope: ProjectScope, last_days: number = 7, signal?: AbortSignal) => {
  return service.get<Res<{ usages: GetProjectUsageItemResponse[] }>>(`/api/memobase/usage?last_days=${last_days}`, undefined, scopeHeaders(scope), signal);
};

export const getConfig = (scope: ProjectScope): Promise<Res<string>> =>
  service.get("/api/memobase/config", undefined, scopeHeaders(scope));

export const updateConfig = (config: string, scope: ProjectScope): Promise<Res<null>> =>
  service.put("/api/memobase/config", {
    config,
  }, scopeHeaders(scope));

export type UserMemoryScope = { userId: string; projectId: string; endpoint: string };
export const scopeHeaders = (scope: ProjectScope) => ({ "x-memoia-project": scope.projectId, "x-memoia-endpoint": scope.endpoint });

export const getPlaygroundMemoryPart = <T>(scope: UserMemoryScope, part: "profiles" | "events" | "maintenance") =>
  service.get<Res<T>>(`/api/memobase/user/${encodeURIComponent(scope.userId)}/memories`, { part }, scopeHeaders(scope));

export const getProjectUserMemories = (scope: UserMemoryScope, signal?: AbortSignal) => {
  return service.get<Res<{ profiles: UserProfile[], events: UserEvent[], maintenance: MaintenanceStatus }>>(`/api/memobase/user/${encodeURIComponent(scope.userId)}/memories`, undefined, scopeHeaders(scope), signal);
}

export const manageProjectUserMemory = (scope: UserMemoryScope, data: Record<string, string>): Promise<Res<null>> =>
  service.post(`/api/memobase/user/${encodeURIComponent(scope.userId)}/memories`, data, scopeHeaders(scope));
