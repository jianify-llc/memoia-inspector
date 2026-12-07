"use server";

import { clearLocale, getProjectContext, setLocale } from "./client";
import { withProviderInvocation } from "@/lib/provider-observation";

export async function readProject() {
  return withProviderInvocation(getProjectContext);
}

export async function saveProject(endpoint: string, key: string) {
  await setLocale(endpoint, key);
}

export async function clearProject() {
  await clearLocale();
}
