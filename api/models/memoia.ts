import type {
  BlobImport, DeleteFact, FactQuery, FlushInput, History, MaintenanceStatus, Operation,
  Operations, Profiles, QueriedFacts, Source, Sources, SourceQuery, UpdateFact,
  UsageEvents, UsageEventsQuery, UserId, UserInput,
} from "@jianify/memoia";
import service, { type Res } from "@/api/http";
import { scopeHeaders, type ProjectScope, type UserMemoryScope } from "@/api/models/memobase";

export type UserProvenanceData = {
  sources: Sources["sources"];
  profiles: Profiles["profiles"];
  history: History["entries"];
  operations: Operations["operations"];
  maintenance: MaintenanceStatus;
};

export type FactFlushPayload = {
  blob_id: string;
  idempotency_key: string;
  append_operation_ids: string[];
};

const userPath = (uid: string) => `/api/memoia/user/${encodeURIComponent(uid)}`;
export const PROVENANCE_PAGE_SIZE = 20;
export const USAGE_EVENTS_PAGE_SIZE = 50;
export const getUserProvenance = (scope: UserMemoryScope, signal?: AbortSignal, page = 0): Promise<Res<UserProvenanceData>> => service.get(`${userPath(scope.userId)}/provenance`, { limit: PROVENANCE_PAGE_SIZE, offset: page * PROVENANCE_PAGE_SIZE }, scopeHeaders(scope), signal);
export const getSource = (scope: UserMemoryScope, sourceId: string, page: SourceQuery = {}): Promise<Res<Source>> =>
  service.get(`${userPath(scope.userId)}/sources/${encodeURIComponent(sourceId)}`, { limit: PROVENANCE_PAGE_SIZE, ...page }, scopeHeaders(scope));
export const deleteSourceMessages = (scope: UserMemoryScope, sourceId: string, messageIds: string[], key: string): Promise<Res<Operation>> =>
  service.post(`${userPath(scope.userId)}/sources/${encodeURIComponent(sourceId)}/messages/delete`, { idempotency_key: key, message_ids: messageIds }, scopeHeaders(scope));
export const getOperation = (scope: UserMemoryScope, key: string | null, operationId?: string): Promise<Res<Operation>> =>
  service.get(`${userPath(scope.userId)}/operations`, key ? { key } : { operation_id: operationId }, scopeHeaders(scope));
export const retryOperation = (scope: UserMemoryScope, operationId: string): Promise<Res<Operation>> => service.post(`${userPath(scope.userId)}/operations`, { operation_id: operationId }, scopeHeaders(scope));
export const sealStagedAppend = (scope: UserMemoryScope, operationId: string): Promise<Res<Operation>> => service.post(`${userPath(scope.userId)}/operations`, { seal_append: operationId }, scopeHeaders(scope));
export const updateFact = (scope: UserMemoryScope, factId: string, input: UpdateFact): Promise<Res<Operation>> =>
  service.put(`${userPath(scope.userId)}/facts/${encodeURIComponent(factId)}`, input, scopeHeaders(scope));
export const deleteFact = (scope: UserMemoryScope, factId: string, input: DeleteFact): Promise<Res<Operation>> =>
  service.post(`${userPath(scope.userId)}/facts/${encodeURIComponent(factId)}/delete`, input, scopeHeaders(scope));
export const createMemoiaUser = (scope: ProjectScope, input: UserInput & { id: string }): Promise<Res<UserId>> =>
  service.post("/api/memoia/user", input, scopeHeaders(scope));
export const importUserBlob = (scope: UserMemoryScope, input: BlobImport): Promise<Res<Operation>> =>
  service.post(`${userPath(scope.userId)}/blobs`, input, scopeHeaders(scope));
export const flushUserBlob = (scope: UserMemoryScope, input: FactFlushPayload): Promise<Res<Operation>> =>
  service.post(`${userPath(scope.userId)}/blobs/flush`, input, scopeHeaders(scope));
export const flushUserMaintenance = (scope: UserMemoryScope, input: FlushInput): Promise<Res<Operation>> =>
  service.post(`${userPath(scope.userId)}/maintenance`, input, scopeHeaders(scope));
export const queryUserFacts = (scope: UserMemoryScope, input: FactQuery = {}): Promise<Res<QueriedFacts>> =>
  service.post(`${userPath(scope.userId)}/facts/query`, input, scopeHeaders(scope));
export const listUsageEvents = (scope: ProjectScope, query: UsageEventsQuery, signal?: AbortSignal): Promise<Res<UsageEvents>> =>
  service.get("/api/memoia/usage/events", query, scopeHeaders(scope), signal);
