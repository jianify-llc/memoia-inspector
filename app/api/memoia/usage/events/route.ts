import { withProviderInvocation } from "@/lib/provider-observation";
import type { UsageEventsQuery } from "@jianify/memoia";
import { createApiError, createApiResponse } from "@/lib/api-response";
import { memoiaApiError } from "@/lib/memoia-api-response";
import { requestProjectScope } from "@/lib/project-scope";
import { memoiaClient } from "@/utils/memoia/client";

const ALLOWED_QUERY_KEYS = new Set(["date", "limit", "user_id", "cursor"]);

export async function GET(...args: Parameters<typeof get>) {
  return withProviderInvocation(() => get(...args));
}

async function get(request: Request) {
  try {
    const search = new URL(request.url).searchParams;
    for (const key of search.keys()) {
      if (!ALLOWED_QUERY_KEYS.has(key) || search.getAll(key).length > 1) {
        return createApiError("INVALID_INPUT", 400);
      }
    }
    const date = search.get("date");
    if (!date) return createApiError("INVALID_INPUT", 400);
    const query: UsageEventsQuery = { date };
    const rawLimit = search.get("limit");
    if (rawLimit !== null) {
      if (!/^\d+$/.test(rawLimit)) return createApiError("INVALID_INPUT", 400);
      const limit = Number(rawLimit);
      if (!Number.isSafeInteger(limit)) return createApiError("INVALID_INPUT", 400);
      query.limit = limit;
    }
    const userId = search.get("user_id");
    if (userId !== null) query.user_id = userId;
    const cursor = search.get("cursor");
    if (cursor !== null) query.cursor = cursor;

    const client = await memoiaClient(requestProjectScope(request));
    if (!client) return createApiError("Project credentials are required", 401);
    return createApiResponse(await client.listUsageEvents(query, { signal: request.signal }));
  } catch (error) {
    return memoiaApiError(error, { passThrough503: true });
  }
}
