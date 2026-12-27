import { AsyncLocalStorage } from "node:async_hooks";
import { MemoiaError, type MemoiaClient } from "@jianify/memoia";
import { bytes, diagnose, integer, integerMetrics, measureResponse, providerCall, queryFields, record, reportedProviderErrors, safeFieldKey, safeString, type Fields } from "./provider-observation";

const user = "/api/users/:uid";
const project = "/api/projects/:project_id";
const routes = [
  ["/api/project/identity", "GET", "project.identity"],
  ["/api/project/config", "GET PATCH", "config.get config.update"],
  ["/api/project/usage", "GET", "usage.get"],
  ["/api/project/usage/events", "GET", "usage.list_events"],
  ["/api/users", "GET POST", "user.list user.create"],
  [user, "GET DELETE", "user.get user.forget"],
  [`${user}/blobs`, "POST", "blob.import"],
  [`${user}/blobs/detail/by-id`, "GET", "blob.get"],
  [`${user}/blobs/flush`, "POST", "blob.flush"],
  [`${user}/flush`, "POST", "maintenance.flush"],
  [`${user}/operations`, "GET", "operation.list"],
  [`${user}/operations/by-key`, "GET", "operation.get_by_key"],
  [`${user}/operations/:operation_id`, "GET", "operation.get"],
  [`${user}/operations/:operation_id/retry`, "POST", "operation.retry"],
  [`${user}/maintenance`, "GET", "maintenance.get"],
  [`${user}/sources`, "GET", "source.list"],
  [`${user}/sources/detail/by-id`, "GET", "source.get"],
  [`${user}/sources/messages/by-id`, "DELETE", "source.delete_messages"],
  [`${user}/facts/query`, "POST", "fact.query"],
  [`${user}/facts/:fact_id`, "PUT DELETE", "fact.update fact.delete"],
  [`${user}/history`, "GET", "history.list"],
  [`${user}/search`, "POST", "memory.search"],
  [`${user}/context`, "POST", "memory.context"],
  [`${user}/profiles`, "GET POST", "profile.list profile.create"],
  [`${user}/profiles/batch`, "POST", "profile.query_batch"],
  [`${user}/profiles/query`, "POST", "profile.query"],
  [`${user}/profiles/:profile_id`, "GET PATCH DELETE", "profile.get profile.update profile.delete"],
  [`${user}/events`, "GET POST", "event.list event.create"],
  [`${user}/events/query`, "POST", "event.query"],
  [`${user}/events/:event_id`, "GET PATCH DELETE", "event.get event.update event.delete"],
  ["/api/projects", "GET POST", "project.list project.create"],
  [project, "PATCH", "project.update"],
  [`${project}/keys`, "GET POST", "key.list key.create"],
  [`${project}/keys/:key_id`, "DELETE", "key.revoke"],
  [`${project}/legacy-token/rotate`, "POST", "key.rotate_legacy"],
].map(([template, methods, operations]) => ({ template, methods: methods.split(" "), operations: operations.split(" "),
  pattern: new RegExp(`^${template.replaceAll(/:\w+/g, "[^/]+")}$`) }));

// Project access/configuration, permanent erasure, evidence corrections and explicit recovery.
const auditedOperations = new Set([
  "project.create", "project.update", "key.create", "key.revoke", "config.update",
  "user.forget", "source.delete_messages", "fact.update", "fact.delete", "operation.retry",
]);

// These SDK fields contain content or opaque caller data at the DTO boundary.
const privateFields = new Set(("content context title summary keywords event_time location interpretation event_tip tag value " +
  "visual_description subject reporter reason expression query search cursor next_cursor profile_config " +
  "attributes metadata data additional_fields name token api_key secret password email message").split(" "));
const presenceOnly = new Set(["message_id", "source_id", "blob_id", "idempotency_key", "request_key", "usage_tag"]);
const callerIdLists = new Set(["message_ids", "source_ids", "blob_ids"]);
const presence: Readonly<Record<string, string>> = { cursor: "has_cursor", next_cursor: "has_next_cursor",
  search: "has_search", query: "has_query",
  project_id: "has_project_id", expires_at: "has_expires_at", start_at: "has_start_at", end_at: "has_end_at" };
const dtoGroups = new Set(["result", "flush", "event_data", "evidence", "fact_time", "error"]);
const dtoRows = new Set(["users", "facts", "profiles", "events", "sources", "keys", "projects", "operations", "entries",
  "messages", "flushes", "blobs", "evidence", "source_messages", "added", "removed", "usages"]);

function dtoString(value: unknown) {
  const clean = safeString(value);
  return clean !== null && /[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b(?:Bearer\s+|eyJ[\w-]+\.|(?:sk[-_]|mka_)[\w-]{8})/iu.test(clean)
    ? null : clean;
}

function projectDto(source: Fields, budget: { left: number; omitted: boolean }, dailyUsage = false): Fields {
  // DailyUsage permits additional fields. Project extra values only within the integer metric contract.
  if (dailyUsage) return { ...integerMetrics(source, budget), date: dtoString(source.date), usage_complete: source.usage_complete };
  const out: Fields = Object.create(null);
  for (const key of Object.keys(source)) {
    if (budget.left-- <= 0) { budget.omitted = true; break; }
    const value = source[key];
    if (!safeFieldKey(key)) continue;
    if (presenceOnly.has(key)) {
      out[`has_${key}`] = Boolean(value);
      continue;
    }
    if (callerIdLists.has(key)) {
      out[`${key}_count`] = Array.isArray(value) ? value.length : null;
      continue;
    }
    if (Object.hasOwn(presence, key)) out[presence[key]] = Boolean(value);
    if (key === "query") out.query_bytes = typeof value === "string" ? bytes(value) : null;
    if (privateFields.has(key)) continue;
    if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
      out[key] = value;
    } else if (typeof value === "string") {
      out[key] = dtoString(value);
    } else if (Array.isArray(value)) {
      if (key === "scopes") {
        out.scopes = value.map(dtoString);
        continue;
      }
      out[`${key}_count`] = value.length;
      if (dtoRows.has(key) && record(value[0])) {
        const rows: Fields = Object.create(null);
        const limit = Math.min(value.length, 100);
        for (let index = 0; index < limit && budget.left > 0; index++) {
          const row = record(value[index]);
          if (row) rows[index] = projectDto(row, budget, key === "usages");
        }
        if (value.length > limit || budget.left <= 0) budget.omitted = true;
        out[key] = rows;
      }
    } else {
      const group = record(value);
      if (group && dtoGroups.has(key)) out[key] = projectDto(group, budget);
    }
  }
  return out;
}

function metadata(source: Fields, operation: string | null, request = false): Fields {
  if (operation === "profile.query_batch") {
    const key = request ? "queries" : "results";
    return { [`${key}_count`]: Array.isArray(source[key]) ? source[key].length : null };
  }
  const budget = { left: 2048, omitted: false };
  // UserData allows arbitrary user fields alongside the SDK's resource metadata.
  const openUserData = operation === "user.get" && !request || operation === "user.create" && request;
  const dto = openUserData ? Object.fromEntries(Object.entries(source).filter(([key]) =>
    ["id", "created_at", "updated_at"].includes(key))) : source;
  const out = projectDto(dto, budget);
  if (operation === "operation.get_by_key" && request) out.has_idempotency_key = true;
  if (operation === "config.get" || operation === "config.update") {
    out.config_fields = Object.hasOwn(source, "profile_config") ? ["profile_config"] : [];
  }
  if (operation?.endsWith(".update") && request) out.modified_fields = Object.keys(source);
  if (!request && operation?.startsWith("usage.")) {
    const key = operation === "usage.list_events" ? "events" : "usages";
    out.usage_row_count = out[`${key}_count`];
    out.usage = out[key] ?? {};
    delete out[key];
  }
  if (budget.omitted || budget.left < 0) out.fields_omitted = true;
  return out;
}

const numericQuery = new Set(["limit", "offset", "last_days", "message_offset", "message_limit", "blob_offset", "blob_limit",
  "evidence_offset", "evidence_limit", "max_token_size"]);
function filters(url: URL) {
  // The SDK validates query DTOs before serializing their scalars to URLSearchParams.
  return Object.fromEntries(Array.from(url.searchParams, ([key, value]) =>
    [key, numericQuery.has(key) ? integer(Number(value)) : key === "order_desc" ? value === "true" : value]));
}

type Attempt = { call: ReturnType<typeof providerCall>; body?: ReturnType<typeof measureResponse>; status: number | null;
  timedOut: boolean; cancelled: boolean; code?: string; retryable?: boolean; operation?: string | null; durationMs?: number;
  bodyError?: "timeout" | "cancelled" | "read_error" | "invalid_json" };
type RequestScope = { readOnly: boolean; deadline?: number; signal?: AbortSignal; body: unknown; attempts: number; current?: Attempt };
const sdkRequest = new AsyncLocalStorage<RequestScope>();
type SdkOptions = { deadline?: number; signal?: AbortSignal };
type SdkRequest = (method: string, path: string, validate: unknown, options?: SdkOptions,
  body?: unknown, successStatus?: number, readOnly?: boolean) => Promise<unknown>;
export const MEMOIA_MAX_ATTEMPTS = 2;

function finish(attempt: Attempt, error?: unknown, retrying = false, result?: unknown) {
  const sdkError = error instanceof MemoiaError ? error : undefined;
  const status = attempt.status;
  const httpFailed = status !== null && (status < 200 || status >= 300);
  const dto = record(result); // The original SDK has already validated successful results here.
  const responseStatus = dtoString(dto?.status);
  const hasOperation = typeof dto?.operation_id === "string";
  const operationStatus = hasOperation ? responseStatus : null;
  const operationError = hasOperation ? record(dto?.error) : undefined;
  let outcome: string;
  if (httpFailed && attempt.bodyError) outcome = "http_error";
  else if (sdkError?.outcome === "unknown") outcome = "unknown";
  else if (error || retrying) {
    if (attempt.bodyError === "invalid_json") outcome = "invalid_response";
    else if (attempt.bodyError === "read_error") outcome = "connection_error";
    else if (attempt.bodyError) outcome = attempt.bodyError;
    else if (httpFailed) outcome = "http_error";
    else if (attempt.cancelled) outcome = "cancelled";
    else if (status === null) outcome = attempt.timedOut ? "timeout" : "connection_error";
    else outcome = "invalid_response";
  } else if (operationStatus === "failed") outcome = "business_error";
  else if (status === 202 || operationStatus === "processing" || operationStatus === "staged") outcome = "accepted";
  else outcome = "completed";
  const code = dtoString(sdkError?.code ?? attempt.code ?? operationError?.code);
  attempt.call.assign(() => ({ ...attempt.body?.fields(), retryable: sdkError?.retryable ?? attempt.retryable ?? operationError?.retryable ?? null,
    sdk_outcome: sdkError?.outcome ?? null, response_status: responseStatus,
    operation_type: hasOperation ? dtoString(dto?.kind) : null, operation_status: operationStatus,
    provider_accepted: hasOperation || status === 202 ? true : null,
    ...(attempt.bodyError ? { error_phase: "response_body", response_body_error: attempt.bodyError } : {}),
    error: { code, type: error || retrying ? "MemoiaError" : null, message: httpFailed ? `Upstream HTTP ${status}` : null } }));
  if (dto) attempt.call.assign(() => ({ response: metadata(dto, attempt.operation ?? null) }));
  attempt.call.finish(outcome, {
    durationMs: attempt.durationMs, critical: auditedOperations.has(attempt.operation ?? ""),
  });
}

/** The vendored SDK's request method owns deadline, retry and result validation.
 * Observe its original promise and let the transport hook create each attempt. */
export function observeMemoiaClient<T extends MemoiaClient>(client: T): T {
  const sdk = client as unknown as { request: SdkRequest };
  const request = sdk.request;
  sdk.request = async function (method, path, validate, options, body, status, readOnly = method === "GET") {
    const scope: RequestScope = { readOnly, deadline: options?.deadline, signal: options?.signal, body, attempts: 0 };
    return sdkRequest.run(scope, async () => {
      try {
        const result = await request.call(this, method, path, validate, options, body, status, readOnly);
        const attempt = scope.current;
        if (attempt) diagnose(() => finish(attempt, undefined, false, result));
        return result;
      } catch (error) {
        const attempt = scope.current;
        if (attempt) {
          const cancelledInBackoff = error instanceof MemoiaError && error.code === "CANCELLED" && attempt.code !== undefined;
          diagnose(() => {
            finish(attempt, cancelledInBackoff ? undefined : error, cancelledInBackoff);
            if (error instanceof Error) reportedProviderErrors.add(error);
          });
        }
        throw error;
      }
    });
  };
  return client;
}

export function observeMemoiaTransport(transport: "service_binding" | "http" | "access_http", send: typeof fetch): typeof fetch {
  return async (input, init) => {
    const scope = sdkRequest.getStore();
    if (!scope) return send(input, init);
    const previous = scope.current;
    if (previous) diagnose(() => finish(previous, undefined, true));
    const call = providerCall("inspector.memoia.request", { provider: "memoia", operation: null, transport,
      http_method: init?.method ?? null, route_template: null, attempt: ++scope.attempts,
      max_attempts: scope.readOnly ? MEMOIA_MAX_ATTEMPTS : 1, has_access_auth: transport === "access_http",
      deadline_ms: integer(scope.deadline), timeout_ms: null, timeout_kind: "sdk_deadline",
      request_body_bytes: typeof init?.body === "string" ? bytes(init.body) : init?.body == null ? 0 : null,
      response_observed_bytes: null, request: null, response: null, response_status: null });
    const attempt: Attempt = { call, status: null, timedOut: false, cancelled: false };
    scope.current = attempt;
    call.assign(() => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const route = routes.find(candidate => candidate.methods.includes(init?.method ?? "") && candidate.pattern.test(url.pathname));
      const operation = attempt.operation = route?.operations[route.methods.indexOf(init?.method ?? "")] ?? null;
      const timeout = new Headers(init?.headers).get("x-memoia-deadline-ms");
      const body = typeof init?.body === "string" ? record(scope.body) : undefined;
      return { operation, route_template: route?.template ?? null, ...queryFields(url),
        timeout_ms: timeout === null ? null : integer(Number(timeout)),
        request: metadata({ ...filters(url), ...body }, operation, true) };
    });
    return call.run(async () => {
      let response: Response;
      try { response = await send(input, init); }
      catch (error) {
        attempt.cancelled = Boolean(scope.signal?.aborted);
        attempt.timedOut = Boolean(init?.signal?.aborted) && !attempt.cancelled;
        attempt.code = "TRANSPORT_ERROR";
        attempt.retryable = scope.readOnly;
        attempt.durationMs = call.elapsed();
        throw error;
      }
      attempt.status = response.status;
      call.headers(response);
      if (response.body === null) attempt.durationMs = call.elapsed();
      if (response.status >= 300 && response.status < 400) {
        call.assign(() => ({ response_body_bytes: response.body === null ? 0 : null }));
        return response;
      }
      attempt.body = diagnose(() => measureResponse(response, undefined, payload => {
        if (!response.ok) {
          const detail = record(record(payload)?.detail);
          const code = detail?.code;
          attempt.code = typeof code === "string" && /^[A-Za-z0-9_]{1,80}$/.test(code) ? code : "HTTP_ERROR";
          attempt.retryable = detail?.retryable === true && ([429, 500, 502, 503, 504].includes(response.status) ||
            (response.status === 409 && ["write_conflict", "lease_lost"].includes(attempt.code)));
        }
      }, () => {
        attempt.bodyError = attempt.body?.end() === "eof" ? "invalid_json" :
          scope.signal?.aborted ? "cancelled" : init?.signal?.aborted ? "timeout" : "read_error";
      }, () => { attempt.durationMs = call.elapsed(); }));
      return attempt.body?.response ?? response;
    });
  };
}
