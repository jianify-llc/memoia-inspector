import { createApiError } from "@/lib/api-response";
import { z } from "zod";

export const SAMPLE_IMPORT_DISABLED_CODE = "SAMPLE_IMPORT_DISABLED";

export function isSampleImportEnabled(): boolean {
  return process.env.INSPECTOR_ENABLE_SAMPLE_IMPORT === "true";
}

export function rejectDisabledSampleImport() {
  return isSampleImportEnabled() ? null : createApiError(SAMPLE_IMPORT_DISABLED_CODE, 403);
}

export function isValidPathSegment(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > 255) return false;
  if (value === "." || value === ".." || value.includes("/") || value.includes("\\")) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return false;
    // encodeURIComponent rejects unpaired surrogates.
    if (character.length === 1 && code >= 0xd800 && code <= 0xdfff) return false;
  }
  return true;
}

const userIdSchema = z.string().uuid();

export function isValidUserId(value: unknown): value is string {
  return userIdSchema.safeParse(value).success;
}
