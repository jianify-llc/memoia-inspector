import { withProviderInvocation } from "@/lib/provider-observation";
import { createApiError, createApiResponse } from "@/lib/api-response";
import { requestProjectScope } from "@/lib/project-scope";
import { memoiaApiError } from "@/lib/memoia-api-response";
import { memoiaClient } from "@/utils/memoia/client";
import { rejectCrossOriginMutation } from "@/lib/mutation-origin";

export async function DELETE(...args: Parameters<typeof remove>) {
  return withProviderInvocation(() => remove(...args));
}

async function remove(_request: Request, { params }: { params: Promise<{ project_id: string; key_id: string }> }) {
  const originError = rejectCrossOriginMutation(_request);
  if (originError) return originError;
  try {
    const client = await memoiaClient(requestProjectScope(_request));
    if (!client) return createApiError("Project credentials are required", 401);
    const { project_id, key_id } = await params;
    await client.revokeKey(project_id, key_id);
    return createApiResponse(null, "Revoked");
  } catch (error) { return memoiaApiError(error); }
}
