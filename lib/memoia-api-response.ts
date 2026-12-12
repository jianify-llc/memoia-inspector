import { MemoiaError } from "@jianify/memoia";
import { createApiError } from "@/lib/api-response";
import { diagnose, reportedProviderErrors, safeString } from "@/lib/provider-observation";

/** Report classified errors, never provider bodies, project tokens or message text. */
export function memoiaApiError(error: unknown, { passThrough503 = false }: { passThrough503?: boolean } = {}) {
  if (error instanceof MemoiaError) {
    if (!reportedProviderErrors.has(error)) {
      diagnose(() => console.error("Memoia management request failed", {
        code: safeString(error.code, 128), status: error.status, outcome: error.outcome,
      }));
    }
    if (error.code === "INVALID_INPUT") return createApiError(error.code, 400);
    const { status } = error;
    const passThrough = status !== null &&
      (status === 503 ? passThrough503 : [401, 403, 404, 409, 410, 413, 422, 429].includes(status));
    return createApiError(error.outcome === "unknown" ? "OUTCOME_UNKNOWN" : error.code, passThrough ? status : 502);
  }
  diagnose(() => console.error("Memoia management request failed", { kind: "UnexpectedError" }));
  return createApiError("Memoia management request failed", 502);
}
