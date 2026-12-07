import { MemoiaClient, MemoiaError } from "@jianify/memoia";

import { cookies } from "next/headers";
import { memoiaConnection, memoiaEndpoint, memoiaSdkTransport } from "@/lib/memoia-transport";
import { MEMOIA_MAX_ATTEMPTS, observeMemoiaClient, observeMemoiaTransport } from "@/lib/memoia-observation";
import { isSampleImportEnabled } from "@/lib/sample-import";

import { COOKIE_NAME, WORKER_COOKIE_NAME, hasManagedProject, projectCredentials } from "./project-credentials";

const USER_COOKIE_PREFIX = "MEMOBASE_INSPECTOR_USER_";
type ProjectScope = { endpoint: string; projectId: string };

async function userCookieName(scope: ProjectScope) {
  const credentials = await projectCredentials();
  if (!credentials) throw new MemoiaError("PROJECT_REQUIRED", 401, false);
  const bytes = new TextEncoder().encode(JSON.stringify([scope.endpoint, scope.projectId, credentials.subject ?? ""]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return USER_COOKIE_PREFIX + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}
const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
};

function clientForCredentials({ endpoint, key: apiKey }: { endpoint: string; key: string }, connection: ReturnType<typeof memoiaConnection>) {
  const options = { apiKey, maxAttempts: MEMOIA_MAX_ATTEMPTS, readTimeoutMs: 10_000 };
  if (endpoint === "worker") {
    const binding = connection.binding;
    if (!binding) return null;
    const send = observeMemoiaTransport("service_binding", (input, init) => binding.fetch(String(input), init));
    return observeMemoiaClient(new MemoiaClient({ ...options, binding: { fetch: send } }));
  }
  return observeMemoiaClient(new MemoiaClient({ ...options, baseUrl: endpoint, fetch: memoiaSdkTransport(endpoint, connection) }));
}

export async function memoiaClient(expected?: { endpoint: string; projectId: string }) {
  const connection = memoiaConnection();
  const credentials = await projectCredentials(undefined, connection);
  if (!credentials) return null;
  if (expected && credentials.endpoint !== expected.endpoint) throw new MemoiaError("PROJECT_CHANGED", 409, false);
  const client = clientForCredentials(credentials, connection);
  if (!client) return null;
  if (expected && (await client.getProjectIdentity()).project_id !== expected.projectId) {
    throw new MemoiaError("PROJECT_CHANGED", 409, false);
  }
  return client;
}

export async function getProjectContext() {
  const connection = memoiaConnection();
  const credentials = await projectCredentials(undefined, connection);
  if (!credentials) return null;
  const client = clientForCredentials(credentials, connection);
  if (!client) return null;
  const { project_id } = await client.getProjectIdentity();
  return {
    endpoint: credentials.endpoint,
    token: credentials.subject ? "" : credentials.key,
    projectId: project_id,
    sampleImportEnabled: isSampleImportEnabled(),
  };
}

export async function setLocale(url: string, key: string) {
  if (hasManagedProject()) throw new MemoiaError("MANAGED_PROJECT_CONFIGURED", 409, false);
  const connection = memoiaConnection();
  const endpoint = memoiaEndpoint(url.trim(), connection);
  const apiKey = key.trim();
  if (!endpoint || !apiKey || endpoint.includes("|") || apiKey.includes("|")) {
    throw new MemoiaError("INVALID_INPUT", 400, false);
  }
  const val = `${endpoint}|${apiKey}`;
  const cookieStore = await cookies();
  const name = connection.managed ? WORKER_COOKIE_NAME : COOKIE_NAME;
  const locale = cookieStore.get(name)?.value;
  if (locale === val) return;
  cookieStore.set(name, val, cookieOptions);
}

export async function clearLocale() {
  const cookieStore = await cookies();
  cookieStore.delete(COOKIE_NAME);
  cookieStore.delete(WORKER_COOKIE_NAME);

}

export async function clearMemoiaUser(scope: ProjectScope) {
  (await cookies()).delete(await userCookieName(scope));
}

/** 读取只使用已分配身份，禁止因刷新／未知结果而隐式创建其他用户。 */
export async function getMemoiaUser(scope: ProjectScope) {
  const uid = (await cookies()).get(await userCookieName(scope))?.value;
  if (!uid) throw new MemoiaError("USER_NOT_INITIALIZED", 409, false);
  return uid;
}

/** 先把稳定身份交付浏览器，再允许另一请求发送供应商写入；响应丢失不会留下无身份创建。 */
export async function prepareMemoiaUser(proposedId: string, scope: ProjectScope) {
  const cookieStore = await cookies();
  const name = await userCookieName(scope);
  const existing = cookieStore.get(name)?.value;
  if (existing) return existing;
  cookieStore.set(name, proposedId, cookieOptions);

  return proposedId;
}

/** 显式创建先查询稳定身份；未知结果只能读回核查，冲突也必须按同一身份确认。 */
export async function initializeMemoiaUser(expectedId: string, scope: ProjectScope, scopedClient: MemoiaClient) {
  const uid = await getMemoiaUser(scope);
  if (uid !== expectedId) throw new MemoiaError("USER_CHANGED", 409, false);
  const client = scopedClient;
  try {
    await client.getUser(uid);
    return uid;
  } catch (error) {
    if (!(error instanceof MemoiaError) || error.status !== 404) throw error;
  }
  try {
    await client.createUser({ id: uid });
  } catch (error) {
    if (!(error instanceof MemoiaError)) throw error;
    if (error.outcome !== "unknown" && error.code !== "user_exists") throw error;
    try {
      await client.getUser(uid);
    } catch {
      // 读不到并不证明未知写入回滚；错误及身份保持供下一次显式初始化核查。
      throw error;
    }
  }
  return uid;
}
