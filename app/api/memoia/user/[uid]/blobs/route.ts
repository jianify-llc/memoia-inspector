import { withProviderInvocation } from "@/lib/provider-observation";
import type { BlobImport } from "@jianify/memoia";
import { createApiError, createApiResponse } from "@/lib/api-response";
import { readJsonObject } from "@/lib/json-body";
import { memoiaApiError } from "@/lib/memoia-api-response";
import { rejectCrossOriginMutation } from "@/lib/mutation-origin";
import { requestProjectScope } from "@/lib/project-scope";
import { isValidPathSegment, isValidUserId, rejectDisabledSampleImport } from "@/lib/sample-import";
import { memoiaClient } from "@/utils/memoia/client";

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
    if (!isValidUserId(uid) || !isValidPathSegment(body.data.source_id) || !isValidPathSegment(body.data.idempotency_key)) {
      return createApiError("INVALID_INPUT", 400);
    }
    // Runtime validation and single-attempt mutation semantics belong to @jianify/memoia;
    // unknown outcomes are never replayed automatically.
    const operation = await client.importBlob(uid, body.data as BlobImport);
    const status = operation.status === "staged" || operation.status === "processing" ? 202 : 200;
    return createApiResponse(operation, operation.status, 0, status);
  } catch (error) {
    return memoiaApiError(error, { passThrough503: true });
  }
}
