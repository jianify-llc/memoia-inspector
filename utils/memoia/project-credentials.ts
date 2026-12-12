import { MemoiaError } from "@jianify/memoia";
import { createRemoteJWKSet, customFetch, errors, jwtVerify } from "jose";
import { cookies, headers } from "next/headers";
import { memoiaConnection, memoiaEndpoint } from "@/lib/memoia-transport";
import { accessVerification, diagnose, list, measureResponse, providerCall, record, reportedProviderErrors, safeString } from "@/lib/provider-observation";

export const COOKIE_NAME = "MEMOBASE_INSPECTOR_LOCALE";
export const WORKER_COOKIE_NAME = "MEMOIA_INSPECTOR_CONNECTION";

export function hasManagedProject() {
  return Boolean(process.env.MEMOIA_PROJECT_KEY || process.env.INSPECTOR_ACCESS_ISSUER ||
    process.env.INSPECTOR_ACCESS_AUDIENCE || process.env.INSPECTOR_ACCESS_OPERATOR_EMAIL);
}

let verifier: { issuer: string; keys: ReturnType<typeof createRemoteJWKSet> } | undefined;
const JWKS_ROUTE = "/cdn-cgi/access/certs";
const JWKS_TIMEOUT_MS = 5000;

export function accessRemoteKeys(issuer: string) {
  return createRemoteJWKSet(new URL(JWKS_ROUTE, issuer), { timeoutDuration: JWKS_TIMEOUT_MS,
    [customFetch]: async (input, init) => {
      const call = providerCall("inspector.cloudflare_access.jwks", { provider: "cloudflare_access", operation: "jwks.fetch",
        transport: "http", http_method: "GET", route_template: JWKS_ROUTE, timeout_ms: JWKS_TIMEOUT_MS,
        timeout_kind: "jose_deadline", attempt: 1, issuer_kind: "cloudflare_access_team", request_body_bytes: 0,
        jwk_count: null, algorithms: null, response_observed_bytes: null, error: { code: null, message: null } });
      return call.run(async () => {
        let response: Response;
        try { response = await fetch(input, init); }
        catch (error) {
          const timeout = init.signal?.aborted || (error instanceof Error && error.name === "TimeoutError");
          call.assign(() => ({ error: { code: timeout ? "ERR_JWKS_TIMEOUT" : "JWKS_TRANSPORT_ERROR", message: null } }));
          call.finish(timeout ? "timeout" : "connection_error");
          throw error;
        }
        call.headers(response);
        if (response.status !== 200) {
          call.assign(() => ({ response_body_bytes: response.body === null ? 0 : null,
            error: { code: "JWKS_HTTP_ERROR", message: `Upstream HTTP ${response.status}` } }));
          call.finish("http_error");
          return response;
        }
        const measured = diagnose(() => measureResponse(response, undefined, raw => {
          const keys = list(record(raw)?.keys);
          const validShape = keys?.every(key => Boolean(record(key)));
          call.assign(() => ({ ...measured?.fields(), jwk_count: keys?.length ?? null,
            algorithms: keys ? [...new Set(keys.slice(0, 512).map(key => safeString(record(key)?.alg)).filter(Boolean))] : null,
            error: { code: validShape ? null : "ERR_JWKS_INVALID", message: null } }));
          call.finish(validShape ? "completed" : "invalid_response");
        }, () => {
          const timeout = init.signal?.aborted === true;
          call.assign(() => ({ ...measured?.fields(), error: { code: timeout ? "ERR_JWKS_TIMEOUT" : "JWKS_INVALID_JSON", message: null } }));
          call.finish(timeout ? "timeout" : "invalid_response");
        }));
        if (!measured || response.body === null) call.finish(response.body === null ? "invalid_response" : "unknown");
        return measured?.response ?? response;
      });
    },
  });
}

function accessDenied(code: string | null) {
  const error = new MemoiaError("ACCESS_REQUIRED", 401, false);
  accessVerification("rejected", code);
  reportedProviderErrors.add(error);
  return error;
}

export async function projectCredentials(cookieStore?: Awaited<ReturnType<typeof cookies>>, connection = memoiaConnection()): Promise<{ endpoint: string; key: string; subject?: string } | null> {
  if (hasManagedProject()) {
    const key = process.env.MEMOIA_PROJECT_KEY?.trim();
    const issuer = process.env.INSPECTOR_ACCESS_ISSUER?.trim();
    const audience = process.env.INSPECTOR_ACCESS_AUDIENCE?.trim();
    const operatorEmail = process.env.INSPECTOR_ACCESS_OPERATOR_EMAIL?.trim().toLowerCase();
    if (!connection.binding || !key?.startsWith("mka_") || !operatorEmail || !audience || !issuer || !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)) {
      throw new MemoiaError("MANAGED_PROJECT_UNAVAILABLE", 503, false);
    }
    const assertion = (await headers()).get("cf-access-jwt-assertion");
    if (!assertion) throw accessDenied("ASSERTION_REQUIRED");
    if (verifier?.issuer !== issuer) {
      verifier = { issuer, keys: accessRemoteKeys(issuer) };
    }
    try {
      const { payload } = await jwtVerify(assertion, verifier.keys, {
        issuer, audience, algorithms: ["RS256"], requiredClaims: ["exp", "sub"],
      });
      if (!payload.sub || typeof payload.email !== "string" || payload.email.toLowerCase() !== operatorEmail || payload.type !== "app") throw new Error("Expected the configured Access operator");
      accessVerification("verified", null);
      return { endpoint: "worker", key, subject: payload.sub };
    } catch (error) {
      throw accessDenied(error instanceof errors.JOSEError ? safeString(error.code, 128) : "ACCESS_OPERATOR_REQUIRED");
    }
  }

  const store = await (cookieStore ?? cookies());
  const name = connection.managed ? WORKER_COOKIE_NAME : COOKIE_NAME;
  const fields = store.get(name)?.value.split("|");
  if (!fields || fields.length !== 2 || !fields[1]) return null;
  const endpoint = memoiaEndpoint(fields[0], connection);
  return endpoint ? { endpoint, key: fields[1] } : null;
}

export async function getPlaygroundSigningKey() {
  const credentials = await projectCredentials();
  if (!credentials) throw new MemoiaError("PROJECT_REQUIRED", 401, false);
  return credentials.key;
}
