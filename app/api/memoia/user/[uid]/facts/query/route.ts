import { withProviderInvocation } from "@/lib/provider-observation";
import type { FactQuery } from "@jianify/memoia";
import { createApiError, createApiResponse } from "@/lib/api-response";
import { readJsonObject } from "@/lib/json-body";
import { memoiaApiError } from "@/lib/memoia-api-response";
import { rejectCrossOriginMutation } from "@/lib/mutation-origin";
import { requestProjectScope } from "@/lib/project-scope";
import { isValidUserId } from "@/lib/sample-import";
import { memoiaClient } from "@/utils/memoia/client";

export async function POST(...args: Parameters<typeof post>) {
  return withProviderInvocation(() => post(...args));
}

async function post(request: Request, { params }: { params: Promise<{ uid: string }> }) {
  const originError = rejectCrossOriginMutation(request);
  if (originError) return originError;
  try {
    const client = await memoiaClient(requestProjectScope(request));
    if (!client) return createApiError("Project credentials are required", 401);
    const body = await readJsonObject(request);
    if (body.error) return body.error;
    const { uid } = await params;
    if (!isValidUserId(uid)) return createApiError("INVALID_INPUT", 400);
    return createApiResponse(await client.queryFacts(uid, body.data as FactQuery, { signal: request.signal }));
  } catch (error) {
    return memoiaApiError(error, { passThrough503: true });
  }
}
