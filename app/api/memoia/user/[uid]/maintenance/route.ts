import { withProviderInvocation } from "@/lib/provider-observation";
import type { FlushInput } from "@jianify/memoia";
import { createApiError, createApiResponse } from "@/lib/api-response";
import { readJsonObject } from "@/lib/json-body";
import { memoiaApiError } from "@/lib/memoia-api-response";
import { rejectCrossOriginMutation } from "@/lib/mutation-origin";
import { memoiaClient } from "@/utils/memoia/client";
import { requestProjectScope } from "@/lib/project-scope";
import { isValidPathSegment, isValidUserId, rejectDisabledSampleImport } from "@/lib/sample-import";

export async function GET(...args: Parameters<typeof get>) {
  return withProviderInvocation(() => get(...args));
}

async function get(request: Request, { params }: { params: Promise<{ uid: string }> }) {
  try {
    const client = await memoiaClient(requestProjectScope(request));
    if (!client) return createApiError("Project credentials are required", 401);
    const { uid } = await params;
    if (!uid) return createApiError("User ID is required", 400);
    return createApiResponse(await client.getMaintenance(uid));
  } catch (error) {
    return memoiaApiError(error);
  }
}

export async function POST(...args: Parameters<typeof post>) {
  return withProviderInvocation(() => post(...args));
}

async function post(request: Request, { params }: { params: Promise<{ uid: string }> }) {
  const disabled = rejectDisabledSampleImport();
  if (disabled) return disabled;
  const originError = rejectCrossOriginMutation(request);
  if (originError) return originError;
  try {
    const client = await memoiaClient(requestProjectScope(request));
    if (!client) return createApiError("Project credentials are required", 401);
    const body = await readJsonObject(request);
    if (body.error) return body.error;
    const { uid } = await params;
    if (!isValidUserId(uid) || !isValidPathSegment(body.data.idempotency_key)) {
      return createApiError("INVALID_INPUT", 400);
    }
    const operation = await client.flushUser(uid, body.data as FlushInput);
    return createApiResponse(operation, operation.status, 0, operation.status === "processing" ? 202 : 200);
  } catch (error) {
    return memoiaApiError(error, { passThrough503: true });
  }
}
