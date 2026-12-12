import { AsyncLocalStorage } from "node:async_hooks";
import SDKOpenAI, { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError, type ClientOptions } from "openai";
import { Stream } from "openai/core/streaming";
import { modelOutput, modelRequest, modelResponse } from "./playground-observation";
import { bytes, diagnose, integer, measureResponse, providerCall, queryFields, record, safeString } from "./provider-observation";

type Attempt = {
  call: ReturnType<typeof providerCall>;
  body?: ReturnType<typeof measureResponse>;
  output: ReturnType<typeof modelOutput>;
  status: number | null;
  signal?: AbortSignal | null;
  failedTransport?: boolean;
  deadline?: boolean;
  durationMs?: number;
  statusParsed?: boolean;
  jsonMediaType?: boolean;
  terminal?: string;
};
type LogicalRequest = { attempt: number; current?: Attempt; maxRetries?: number };
const requestScope = new AsyncLocalStorage<LogicalRequest>();
const streaming = new WeakMap<object, Attempt>();

function finish(attempt: Attempt, outcome: string, streamError?: unknown) {
  attempt.call.assign(() => ({ ...attempt.output.fields(), ...attempt.body?.fields(),
    ...(!attempt.statusParsed && attempt.status !== null && (attempt.status < 200 || attempt.status >= 300)
      ? { error: { code: null, type: null, message: `Upstream HTTP ${attempt.status}` } } : {}) }));
  // A stream can still fail after response.completed. Preserve the provider's terminal outcome.
  if (streamError !== undefined) attempt.call.assign(() => ({ stream_error: true }));
  attempt.call.finish(outcome, { durationMs: attempt.durationMs, exception: streamError !== undefined });
}

function classify(attempt: Attempt, error?: unknown): string {
  if (error instanceof APIConnectionTimeoutError) return "timeout";
  if (error instanceof APIUserAbortError) return "cancelled";
  if (error instanceof APIConnectionError) return "connection_error";
  const status = error instanceof APIError ? error.status ?? attempt.status : attempt.status;
  if (status !== null && (status < 200 || status >= 300)) return "http_error";
  if (attempt.signal?.aborted) return "cancelled";
  if (attempt.deadline) return "timeout";
  if (attempt.failedTransport) return "connection_error";
  if (error instanceof APIError) return "provider_error";
  return "invalid_response";
}

class ObservedOpenAI extends SDKOpenAI {
  override buildRequest(...args: Parameters<SDKOpenAI["buildRequest"]>) {
    const request = requestScope.getStore();
    if (request) request.maxRetries = integer(args[0].maxRetries ?? this.maxRetries) ?? 2;
    return super.buildRequest(...args);
  }

  protected override async fetchWithAuth(url: RequestInfo, init: RequestInit, timeout: number,
    controller: AbortController, schemes?: { bearerAuth?: boolean; adminAPIKeyAuth?: boolean }) {
    const request = requestScope.getStore();
    if (!request) return super.fetchWithAuth(url, init, timeout, controller, schemes);
    if (request.current) finish(request.current, classify(request.current));
    const call = providerCall("inspector.openai.responses", { provider: "openai", operation: "responses.create", transport: "http",
      http_method: init.method ?? null, route_template: "/responses", attempt: ++request.attempt,
      max_retries: request.maxRetries ?? this.maxRetries, timeout_ms: timeout, timeout_kind: "sdk_request",
      request_body_bytes: typeof init.body === "string" ? bytes(init.body) : init.body == null ? 0 : null,
      headers_ms: null, first_byte_ms: null, terminal_ms: null, response_observed_bytes: null });
    const attempt: Attempt = { call, output: modelOutput(), status: null, signal: init.signal };
    request.current = attempt;
    call.assign(() => modelResponse(undefined, null));
    call.assign(() => ({ ...queryFields(new URL(url instanceof Request ? url.url : String(url))),
      ...modelRequest(typeof init.body === "string" ? JSON.parse(init.body) : undefined) }));
    return call.run(async () => {
      let response: Response;
      try {
        response = await super.fetchWithAuth(url, init, timeout, controller, schemes);
      } catch (error) {
        attempt.failedTransport = true;
        attempt.deadline = !init.signal?.aborted && (controller.signal.aborted || diagnose(() => {
          const cause = record(error)?.cause;
          return /timed? ?out/i.test(String(error) + String(cause ?? ""));
        }));
        attempt.durationMs = call.elapsed();
        throw error;
      }
      attempt.status = response.status;
      call.headers(response);
      attempt.jsonMediaType = diagnose(() => {
        const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        return mediaType === "application/json" || Boolean(mediaType?.endsWith("+json"));
      });
      call.assign(() => ({ headers_ms: call.elapsed() }));
      if (response.body === null) attempt.durationMs = call.elapsed();
      attempt.body = diagnose(() => measureResponse(response, () => call.assign(() => ({ first_byte_ms: call.elapsed() })),
        undefined, undefined, () => {
          attempt.durationMs = call.elapsed();
          if (!response.ok && attempt.body?.end() === "cancelled") finish(attempt, "http_error");
        }));
      return attempt.body?.response ?? response;
    });
  }

  protected override makeStatusError(status: number, raw: object, message: string | undefined, headers: Headers) {
    const error = super.makeStatusError(status, raw, message, headers);
    const attempt = requestScope.getStore()?.current;
    if (attempt) {
      attempt.statusParsed = true;
      attempt.call.assign(() => modelResponse(raw, status));
    }
    return error;
  }
}
// The SDK derives its default User-Agent from constructor.name. Next's
// production minifier renames classes, so set the protocol name explicitly.
Object.defineProperty(ObservedOpenAI, "name", { value: "OpenAI" });

/** Observe the SDK's native parsing result while preserving its error identity. */
export async function observePlaygroundRequest<T>(work: () => PromiseLike<T>): Promise<T> {
  return requestScope.run({ attempt: 0 }, async () => {
    try {
      const result = await work();
      const attempt = requestScope.getStore()?.current;
      if (attempt && result instanceof Stream) streaming.set(result, attempt);
      else if (attempt) {
        attempt.call.assign(() => modelResponse(result, attempt.status));
        diagnose(() => attempt.output.replace(record(result)?.output));
        finish(attempt, record(result) ? "completed" : "invalid_response");
      }
      return result;
    } catch (error) {
      const attempt = requestScope.getStore()?.current;
      if (attempt) finish(attempt, classify(attempt, error));
      throw error;
    }
  });
}

export function observePlaygroundEvent(stream: Stream<unknown>, raw: unknown) {
  diagnose(() => {
    const attempt = streaming.get(stream);
    const event = record(raw);
    if (!attempt || typeof event?.type !== "string") return;
    attempt.output.event(event);
    if (["response.completed", "response.failed", "response.incomplete", "error"].includes(event.type)) {
      const response = record(event.response);
      attempt.terminal = response?.status === "completed" && event.type === "response.completed" ? "completed" :
        event.type === "response.incomplete" ? "incomplete" : "provider_error";
      attempt.call.assign(() => ({ ...modelResponse(response ?? event, attempt.status), terminal_ms: attempt.call.elapsed() }));
      attempt.output.replace(response?.output);
    } else if (event.type === "response.created" || event.type === "response.in_progress") {
      attempt.call.assign(() => modelResponse(event.response, attempt.status));
    } else if (event.type === "response.refusal.delta") {
      attempt.terminal = "refused";
      attempt.call.assign(() => ({ terminal_ms: attempt.call.elapsed() }));
    }
  });
}

export function finishPlaygroundStream(stream: Stream<unknown>, cancelled: boolean, error: unknown) {
  const attempt = streaming.get(stream);
  if (!attempt) return;
  streaming.delete(stream);
  attempt.call.assign(() => ({ stream_end: attempt.body?.end() ?? null }));
  if (error instanceof APIError && attempt.terminal === undefined) {
    attempt.call.assign(() => ({ error: { code: safeString(error.code), type: safeString(error.type), message: null } }));
  }
  const outcome = attempt.terminal ?? (cancelled || attempt.signal?.aborted ? "cancelled" :
    error instanceof SyntaxError || attempt.jsonMediaType ? "invalid_response" :
      error instanceof APIError ? classify(attempt, error) : "stream_interrupted");
  finish(attempt, outcome, error);
}

/** Optional Playground owns its provider client; management routes never initialize it. */
export function playgroundClient(options: ClientOptions = {}) {
  return new ObservedOpenAI({ baseURL: process.env.OPENAI_BASE_URL, apiKey: process.env.OPENAI_API_KEY,
    // The old streamText path used two transport retries; do not add another layer.
    maxRetries: 2, logLevel: "off", ...options });
}
