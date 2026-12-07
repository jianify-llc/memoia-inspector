import { withProviderInvocation } from "@/lib/provider-observation";
import { z } from "zod";
import { createApiError, createApiResponse } from "@/lib/api-response";
import { readJsonObject } from "@/lib/json-body";
import { memoiaApiError } from "@/lib/memoia-api-response";
import { rejectCrossOriginMutation } from "@/lib/mutation-origin";
import { requestProjectScope } from "@/lib/project-scope";
import { rejectDisabledSampleImport } from "@/lib/sample-import";
import { memoiaClient } from "@/utils/memoia/client";

const createUserSchema = z.object({
  id: z.string().uuid(),
  data: z.record(z.string(), z.unknown()).nullable().optional(),
}).strict();

export async function POST(...args: Parameters<typeof post>) {
  return withProviderInvocation(() => post(...args));
}

async function post(request: Request) {
  const disabled = rejectDisabledSampleImport();
  if (disabled) return disabled;
  const originError = rejectCrossOriginMutation(request);
  if (originError) return originError;
  try {
    const client = await memoiaClient(requestProjectScope(request));
    if (!client) return createApiError("Project credentials are required", 401);
    const body = await readJsonObject(request);
    if (body.error) return body.error;
    const parsed = createUserSchema.safeParse(body.data);
    if (!parsed.success) return createApiError("INVALID_INPUT", 400);
    const created = await client.createUser(parsed.data);
    return createApiResponse(created, "Created", 0, 201);
  } catch (error) {
    return memoiaApiError(error, { passThrough503: true });
  }
}
