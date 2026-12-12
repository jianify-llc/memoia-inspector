import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { getCloudflareContext } from "@opennextjs/cloudflare";

type Scalar = string | number | boolean;
export type Fields = Record<string, unknown>;
type Span = {
  spanContext(): { traceId?: string; spanId?: string };
  setAttributes(fields: Record<string, Scalar>): void;
  end(): void;
};
type Tracing = { startActiveSpan<T>(name: string, work: (span: Span) => T): T };
type Invocation = { normal: number; priority: number; pending: number; droppedNormal: number; droppedPriority: number;
  droppedBytes: number; lastDroppedFailure?: { provider: string | null; outcome: string | null }; tracing?: Tracing };
const invocation = new AsyncLocalStorage<Invocation>();
// The same exception can reach an API error handler after its provider attempt has been logged.
export const reportedProviderErrors = new WeakSet<Error>();
const LINE_BYTES = 16 * 1024;
const SPAN_ATTRIBUTES = 64;
const SPAN_BYTES = 8 * 1024;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const PART_KEYS = ["event", "provider_call_id", "provider", "operation", "transport", "attempt", "trace_id", "span_id", "outcome"];

export function diagnose<T>(work: () => T): T | undefined {
  try { return work(); } catch { return undefined; }
}

export function withProviderInvocation<T>(work: () => T): T {
  if (invocation.getStore()) return work();
  const tracing = diagnose(() => getCloudflareContext<Record<string, unknown>, { tracing?: Tracing }>().ctx.tracing);
  const budget: Invocation = { normal: 184 * 1024, priority: 7 * 1024, pending: 1,
    droppedNormal: 0, droppedPriority: 0, droppedBytes: 0, tracing };
  return invocation.run(budget, () => {
    let result: T;
    try { result = work(); }
    catch (error) { finishInvocation(budget); throw error; }
    if (result instanceof Promise) void result.then(() => finishInvocation(budget), () => finishInvocation(budget));
    else finishInvocation(budget);
    return result;
  });
}

function finishInvocation(budget: Invocation) {
  if (--budget.pending !== 0 || !budget.droppedBytes) return;
  // Normal and priority events cannot consume the 1 KiB reserved for this bounded summary.
  diagnose(() => console.error(JSON.stringify({
    event: "provider.call.budget_exhausted",
    dropped_normal_count: budget.droppedNormal, dropped_priority_count: budget.droppedPriority,
    dropped_bytes: budget.droppedBytes, last_dropped_failure: budget.lastDroppedFailure ?? null,
  })));
}

/** The route returns its HTTP response before the Playground producer finishes. */
export function holdProviderInvocation() {
  const budget = invocation.getStore();
  if (!budget) return;
  budget.pending++;
  return () => finishInvocation(budget);
}

export const bytes = (value: string) => Buffer.byteLength(value, "utf8");
export const integer = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
export const record = (value: unknown): Fields | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
export const list = (value: unknown): unknown[] | undefined => Array.isArray(value) ? value : undefined;

export function safeString(value: unknown, limit = 256): string | null {
  if (typeof value !== "string" || !value || value.length > limit || bytes(value) > limit) return null;
  return value.replace(CONTROLS, " ");
}

export function safeFieldKey(key: string, kind?: "integer_metric"): boolean {
  const forbidden = kind === "integer_metric" ? /[\s"'<>?=&@]|:\/\//u : /[\s"'<>?=&/@]/u;
  return safeString(key, 128) === key && !forbidden.test(key) && key !== "__proto__" && key !== "constructor";
}

export function integerMetrics(source: Fields, budget: { left: number }, depth = 0): Fields {
  const out: Fields = Object.create(null);
  for (const key in source) {
    if (!Object.hasOwn(source, key)) continue;
    if (--budget.left < 0) break;
    if (!safeFieldKey(key, "integer_metric")) continue;
    const value = source[key];
    if (integer(value) !== null) {
      out[key] = value;
    } else if (key.endsWith("_details")) {
      const group = record(value);
      out[key] = group && depth < 8 ? integerMetrics(group, budget, depth + 1) : null;
    }
  }
  return out;
}

export function retryAfter(headers: Headers): number | null {
  const millis = headers.get("retry-after-ms");
  if (millis !== null && millis.trim() && Number.isFinite(Number(millis)) && Number(millis) >= 0) return Number(millis);
  const retry = headers.get("retry-after");
  if (!retry?.trim()) return null;
  if (Number.isFinite(Number(retry))) return Number(retry) >= 0 ? Number(retry) * 1000 : null;
  const date = Date.parse(retry);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

export function queryFields(url: URL): Fields {
  const query: Fields = {};
  for (const key of ["api-version", "version", "alt"]) {
    const values = url.searchParams.getAll(key);
    if (values.length) query[key] = values.length === 1 ? safeString(values[0]) : values.map(value => safeString(value));
  }
  return { request_query_param_count: url.searchParams.size, request_query: query };
}

const jsonBytes = (value: unknown) => bytes(JSON.stringify(value) ?? "null");

function* splitValue(value: unknown, limit: number): Generator<unknown> {
  if (jsonBytes(value) <= limit) yield value;
  else if (Array.isArray(value) && value.length > 1) {
    const middle = Math.ceil(value.length / 2);
    yield* splitValue(value.slice(0, middle), limit);
    yield* splitValue(value.slice(middle), limit);
  } else if (Array.isArray(value) && value.length === 1) {
    for (const item of splitValue(value[0], limit - 2)) yield [item];
  } else if (record(value)) yield* splitFields(value as Fields, limit);
  else yield { log_fields_omitted: true };
}

function* splitFields(fields: Fields, limit: number): Generator<Fields> {
  let part: Fields = Object.create(null);
  let size = 2;
  for (const [key, value] of Object.entries(fields)) {
    const overhead = jsonBytes(key) + 2;
    for (const fragment of splitValue(value, limit - overhead - 2)) {
      const fieldBytes = overhead + jsonBytes(fragment);
      if (size + fieldBytes > limit || Object.hasOwn(part, key)) {
        if (size > 2) yield part;
        part = Object.create(null);
        size = 2;
      }
      part[key] = fragment;
      size += fieldBytes;
    }
  }
  if (size > 2) yield part;
}

function log(fields: Fields, budget: Invocation | undefined, failed: boolean) {
  const line = JSON.stringify(fields);
  let lines = [line];
  if (bytes(line) > LINE_BYTES) {
    const header = Object.fromEntries(PART_KEYS.map(key => [key, fields[key]]));
    const groups = Object.fromEntries(Object.entries(fields).filter(([key]) => !Object.hasOwn(header, key)));
    const parts = [...splitFields(groups, LINE_BYTES - jsonBytes(header) - 64)];
    lines = parts.map((part, index) => JSON.stringify({ ...header, ...part, part_index: index + 1, part_count: parts.length }));
  }
  if (budget) {
    let cost = lines.reduce((total, value) => total + bytes(value) + 1, 0);
    const available = budget.normal + (failed ? budget.priority : 0);
    if (cost > available) {
      budget.droppedBytes += cost;
      if (!failed) {
        budget.droppedNormal++;
        return;
      }
      budget.droppedPriority++;
      budget.lastDroppedFailure = { provider: safeString(fields.provider, 64), outcome: safeString(fields.outcome, 64) };
      // A full snapshot can exceed even the failure reserve. Keep its correlation and error code if they fit.
      const compact = JSON.stringify({ ...Object.fromEntries(PART_KEYS.map(key => [key, fields[key]])),
        http_status: fields.http_status, error: fields.error, log_fields_omitted: true });
      cost = bytes(compact) + 1;
      if (cost > available) return;
      lines = [compact];
    }
    budget.priority -= Math.max(0, cost - budget.normal);
    budget.normal = Math.max(0, budget.normal - cost);
  }
  for (const value of lines) {
    if (failed) console.error(value);
    else console.info(value);
  }
}

const spanPriority = new Map(("provider operation transport provider_call_id http_method route_template attempt max_attempts max_retries " +
  "http_status outcome duration_ms timeout_ms response_status incomplete_reason error.code error.type upstream_request_id " +
  "upstream_cf_ray response_id request.model response.model previous_response_id comparison_response_id " +
  "usage.input_tokens usage.output_tokens usage.total_tokens usage_complete").split(" ").map((key, idx) => [key, idx]));
const escapeKey = (key: string) => key.replaceAll("\\", "\\\\").replaceAll(".", "\\.");

function spanFields(fields: Fields) {
  const flat: [string, Scalar][] = [];
  let omitted = false, nodes = 2048;
  function visit(value: unknown, path: string, depth: number) {
    if (--nodes < 0 || depth > 10 || bytes(path) > 128) { omitted = true; return; }
    if (Array.isArray(value)) {
      if (!value.length) return;
      value = JSON.stringify(value);
    } else if (record(value)) {
      for (const [key, child] of Object.entries(value as Fields)) {
        visit(child, `${path}.${escapeKey(key)}`, depth + 1);
        if (nodes < 0) break;
      }
      return;
    }
    if (value === null || value === undefined) return;
    if (typeof value === "string" && bytes(value) > 256) { omitted = true; return; }
    if (typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) flat.push([path, value]);
  }
  for (const [key, value] of Object.entries(fields)) {
    if (key !== "event" && key !== "trace_id" && key !== "span_id") visit(value, escapeKey(key), 1);
  }
  // Reserve the marker only if the complete encoded attributes actually exceed a limit.
  if (!omitted && flat.length <= SPAN_ATTRIBUTES) {
    const complete = Object.fromEntries(flat);
    if (jsonBytes(complete) <= SPAN_BYTES) return complete;
  }
  flat.sort(([left], [right]) => (spanPriority.get(left) ?? 100) - (spanPriority.get(right) ?? 100));
  const out: Record<string, Scalar> = Object.create(null);
  out.span_fields_omitted = true;
  let size = jsonBytes(out), count = 1;
  for (const [key, value] of flat) {
    if (count >= SPAN_ATTRIBUTES) break;
    const cost = jsonBytes(key) + jsonBytes(value) + 2;
    if (size + cost > SPAN_BYTES) continue;
    out[key] = value;
    size += cost;
    count++;
  }
  return out;
}

function spanId(id: unknown, size: number): string | null {
  return typeof id === "string" && id.length === size && /^[0-9a-f]+$/i.test(id) && /[^0]/.test(id) ? id : null;
}

export function providerCall(name: string, tags: Fields) {
  const budget = invocation.getStore();
  const start = performance.now();
  const fields: Fields = { event: "provider.call", provider_call_id: diagnose(randomUUID) ?? null, ...tags,
    trace_id: null, span_id: null, http_status: null, response_body_bytes: null,
    upstream_request_id: null, upstream_cf_ray: null, content_length: null, retry_after_ms: null };
  let span: Span | undefined, finished = false;
  const assign = (project: () => Fields) => { diagnose(() => Object.assign(fields, project())); };
  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      let result: Promise<T> | undefined;
      const runOnce = () => result ??= (async () => work())();
      const traced = diagnose(() => budget?.tracing?.startActiveSpan(name, active => {
        if (result) return result;
        span = active;
        assign(() => {
          const context = active.spanContext();
          return { trace_id: spanId(context.traceId, 32), span_id: spanId(context.spanId, 16) };
        });
        return runOnce();
      }));
      // The caller receives the original work's promise even if the tracer wraps it.
      if (traced && traced !== result) void Promise.resolve(traced).catch(() => undefined);
      return runOnce();
    },
    assign,
    headers(response: Response) {
      fields.http_status = response.status;
      assign(() => {
        const length = response.headers.get("content-length");
        return {
          upstream_request_id: safeString(response.headers.get("x-request-id"), 128),
          upstream_cf_ray: safeString(response.headers.get("cf-ray"), 128),
          content_length: length !== null && /^\d+$/.test(length) ? integer(Number(length)) : null,
          retry_after_ms: retryAfter(response.headers),
        };
      });
    },
    elapsed: () => Math.round(performance.now() - start),
    finish(outcome: string, options: { durationMs?: number; critical?: boolean; exception?: boolean } = {}) {
      if (finished) return;
      finished = true;
      fields.outcome = outcome;
      fields.duration_ms = options.durationMs ?? Math.round(performance.now() - start);
      const spanComplete = diagnose(() => {
        if (!span) return false;
        try {
          const attributes = spanFields(fields);
          span.setAttributes(attributes);
          return !attributes.span_fields_omitted;
        } finally {
          span.end();
        }
      });
      const retried = typeof fields.attempt === "number" && fields.attempt > 1;
      if (spanComplete === undefined) fields.span_error = true;
      const failed = spanComplete === undefined || options.exception || (outcome !== "completed" && outcome !== "accepted");
      if (failed || !spanComplete || retried || options.critical) {
        diagnose(() => log(fields, budget, failed));
      }
    },
  };
}

export type ProviderCall = ReturnType<typeof providerCall>;

/** Count only bytes read by the consumer. No tee, cloning, or independent read. */
export function measureResponse(response: Response, onFirstByte?: () => void,
  onJson?: (value: unknown) => void, onJsonError?: () => void, onEnd?: () => void) {
  const original = response.body;
  let observed = 0, complete = original === null, started = complete;
  let end: "eof" | "cancelled" | "read_error" | null = complete ? "eof" : null;
  let measured: Response | undefined;
  function endRead(reason: typeof end) {
    if (end !== null) return;
    end = reason;
    diagnose(() => onEnd?.());
  }
  function bodyReader() {
    const originalBody = original;
    if (measured || !originalBody) return measured ?? response;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        reader ??= originalBody.getReader();
        started = true;
        const item = await reader.read().catch((error: unknown) => {
          endRead("read_error");
          reader?.releaseLock();
          throw error;
        });
        if (end === "cancelled") return;
        if (item.done) {
          complete = true;
          endRead("eof");
          reader.releaseLock();
          controller.close();
        } else {
          if (!observed && item.value.byteLength) diagnose(() => onFirstByte?.());
          observed += item.value.byteLength;
          controller.enqueue(item.value);
        }
      },
      async cancel(reason) {
        endRead("cancelled");
        if (!reader) return originalBody.cancel(reason);
        try { await reader.cancel(reason); } finally { reader.releaseLock(); }
      },
    }, { highWaterMark: 0 });
    return measured = new Response(body);
  }
  return {
    response: original || onJson || onJsonError ? new Proxy(response, {
      get(target, key) {
        if (key === "body") return bodyReader().body;
        if (key === "bodyUsed") return measured?.bodyUsed ?? target.bodyUsed;
        if (key === "text") return () => bodyReader().text();
        if (key === "json") return async () => {
          try {
            const value: unknown = await bodyReader().json();
            diagnose(() => onJson?.(value));
            return value;
          } catch (error) {
            diagnose(() => onJsonError?.());
            throw error;
          }
        };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) : response,
    fields: () => ({ response_body_bytes: complete ? observed : null, response_observed_bytes: started ? observed : null }),
    end: () => end,
  };
}

export function accessVerification(outcome: "verified" | "rejected", code: string | null) {
  diagnose(() => log({ event: "cloudflare_access.verify", provider: "cloudflare_access", algorithm: "RS256",
    issuer_kind: "cloudflare_access_team", outcome, error: { code, message: null } }, invocation.getStore(), outcome === "rejected"));
}
