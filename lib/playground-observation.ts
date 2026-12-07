import { bytes, integer, integerMetrics, list, record, safeFieldKey, safeString, type Fields } from "./provider-observation";

const PRIVATE_FIELDS = new Set(("prompt userprompt developerprompt systemprompt instructions custominstructions developer system input output messages message content contents contenttext " +
  "description schema arguments results result encryptedcontent outputtext inputtext outputparsed refusal delta logprobs " +
  "summarytext thinking transcript context completion reasoningcontent query search searchquery searchterm reason detail traceback stack stacktrace cause " +
  "error error.message errormessage errordescription errorbody errordetail errorstack errortext exceptionmessage debugmessage " +
  "headers upstreamheaders rawheaders upstream.headers raw.headers responseheaders requestheaders authorization proxyAuthorization cookie setcookie rawpayload rawresponse rawrequest " +
  "apikey privatekey publickey secret clientsecret accesstoken refreshtoken sessiontoken token continuationtoken " +
  "credential credentials signature bearer jwt claims password passphrase otp email phonenumber phone user userid username safetyidentifier " +
  "idtoken authtoken pagetoken nextpagetoken resumetoken connectionstring databaseurl metadata promptcachekey url uri imageurl fileuri filename " +
  "title subject note notes profile profiles facts entries attachments attach files file attachedfiles rawbody body").toLowerCase().split(" "));
const GROUPS = new Set(["reasoning", "text", "text.format", "tool_choice", "prompt_cache_options", "cache_diagnostics",
  "prompt_cache_diagnostics", "context_management", "stream_options", "incomplete_details"]);
const LISTS = new Set(["include", "modalities", "response_modalities", "context_management"]);
const normalize = (key: string) => key.toLowerCase().replaceAll(/[_-]/g, "");

function privateField(key: string, path: string) {
  const normalized = normalize(key);
  return (PRIVATE_FIELDS.has(normalized) && path !== "reasoning.context" && path !== "reasoning.summary") ||
    /^cfaccess|(?:privatekey|authorization|cookie|secret|errormessage|credential|apikey|password)/.test(normalized) ||
    (normalized === "summary" && path !== "reasoning.summary") || (normalized === "text" && path !== "text");
}

function entries(source: Fields, budget: { left: number }, visit: (key: string, value: unknown) => void) {
  for (const key in source) {
    if (!Object.hasOwn(source, key)) continue;
    if (--budget.left < 0) break;
    if (safeFieldKey(key)) visit(key, source[key]);
  }
}

function shape(value: unknown, budget: { left: number }) {
  if (typeof value === "string") return { type: "string", utf8_bytes: bytes(value) };
  if (Array.isArray(value)) return { type: "array", count: value.length, utf8_bytes: null };
  const object = record(value);
  if (!object) return null;
  const keys: string[] = [];
  let count = 0;
  // Count this level independently of the nested traversal limit.
  for (const key in object) {
    if (!Object.hasOwn(object, key)) continue;
    count++;
    if (budget.left > 0 && safeFieldKey(key) && !privateField(key, key)) {
      keys.push(key);
      budget.left--;
    }
  }
  return { type: "object", count, keys, utf8_bytes: null };
}

function controls(source: Fields | undefined, budget = { left: 512 }, path = "", depth = 0): Fields | null {
  if (!source) return null;
  const out: Fields = Object.create(null);
  entries(source, budget, (key, value) => {
    const location = path ? `${path}.${key}` : key;
    if (privateField(key, location) || location === "tool_choice.name" || (depth === 0 && ["usage", "tools", "id", "status"].includes(key)) ||
      (location === "text" && !record(value))) return;
    if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
      out[key] = value;
    } else if (typeof value === "string") {
      const clean = safeString(value);
      const sensitive = clean !== null && /\b(?:https?|wss?|data|file):|\b(?:bearer\s+|eyJ[A-Za-z0-9_-]+\.|(?:sk[-_]|mka_)[\w-]{8})|[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu.test(clean);
      out[key] = clean !== null && !sensitive ? clean : shape(value, budget);
    } else if (depth < 9 && Array.isArray(value) && LISTS.has(location) && value.length <= 32) {
      out[key] = value.map(item => record(item) ? controls(record(item), budget, location, depth + 1) : safeString(item));
    } else if (depth < 9 && GROUPS.has(location) && record(value)) {
      out[key] = controls(record(value), budget, location, depth + 1);
    } else {
      out[key] = shape(value, budget);
    }
  });
  if (budget.left < 0) out.fields_omitted = true;
  return out;
}

function increment(counts: Fields, key: unknown, by = 1) {
  const label = safeString(key, 128);
  if (!label || !safeFieldKey(label)) return;
  counts[label] = (integer(counts[label]) ?? 0) + by;
}

function requestInput(value: unknown) {
  const items = list(value);
  const types: Fields = Object.create(null), roles: Fields = Object.create(null), parts: Fields = Object.create(null);
  const breakpointTtls: Fields = Object.create(null);
  let breakpoints = 0, scanned = 0, truncated = false;
  for (const item of items ?? []) {
    if (++scanned > 2048) { truncated = true; break; }
    const entry = record(item);
    increment(types, entry?.type ?? (entry?.role ? "message" : null));
    increment(roles, entry?.role);
    for (const part of list(entry?.content) ?? []) {
      if (++scanned > 2048) { truncated = true; break; }
      const block = record(part);
      increment(parts, block?.type);
      const breakpoint = record(block?.prompt_cache_breakpoint);
      if (breakpoint?.mode === "explicit") {
        breakpoints++;
        increment(breakpointTtls, breakpoint.ttl ?? "default");
      }
    }
  }
  return { input_item_count: items?.length ?? null, input_item_types: items ? types : null,
    input_roles: items ? roles : null, input_content_types: items ? parts : null,
    input_text_bytes: typeof value === "string" ? bytes(value) : null,
    explicit_cache_breakpoint_count: value === undefined || truncated ? null : breakpoints,
    explicit_cache_breakpoint_ttls: items ? breakpointTtls : null, input_scan_truncated: truncated };
}

function tools(value: unknown) {
  const items = list(value);
  const types = new Set<string>();
  let strict = 0, custom = 0;
  // Playground currently registers no fixed tools. Function and custom names come from callers.
  for (const item of items ?? []) {
    const tool = record(item);
    const type = safeString(tool?.type);
    if (type) types.add(type);
    if (type === "function" || type === "custom") custom++;
    if (tool?.strict === true) strict++;
  }
  return { tool_count: items?.length ?? null, tool_types: items ? [...types] : null, tool_names: items ? [] : null,
    custom_tool_count: items ? custom : null, strict_tool_count: items ? strict : null };
}

export function modelRequest(value: unknown): Fields {
  const source = record(value);
  const projected = controls(source);
  const previous = safeString(source?.previous_response_id, 128);
  return {
    request: { ...projected, model: safeString(source?.model), service_tier: safeString(source?.service_tier),
      stream: typeof source?.stream === "boolean" ? source.stream : null, store: typeof source?.store === "boolean" ? source.store : null,
      reasoning: record(source?.reasoning) ? projected?.reasoning ?? null : null,
      text: record(source?.text) ? projected?.text ?? null : null,
      prompt_cache_options: record(source?.prompt_cache_options) ? projected?.prompt_cache_options ?? null : null,
      prompt_cache_retention: safeString(source?.prompt_cache_retention), previous_response_id: undefined, comparison_response_id: undefined,
      ...requestInput(source?.input), ...tools(source?.tools) },
    previous_response_id: previous, has_previous_response_id: source ? Boolean(source.previous_response_id) : null,
    // Playground uses the actual previous response for comparison. It has no separate comparison request field.
    comparison_response_id: previous, has_comparison_response_id: source ? Boolean(source.previous_response_id) : null,
    has_prompt_cache_key: source ? Boolean(source.prompt_cache_key) : null,
  };
}

function modelUsage(raw: unknown, budget: { left: number }): Fields {
  const source = record(raw);
  const usage = source ? integerMetrics(source, budget) : null;
  const input = integer(source?.input_tokens), output = integer(source?.output_tokens), total = integer(source?.total_tokens);
  const rawInput = record(source?.input_tokens_details), rawOutput = record(source?.output_tokens_details);
  const cached = integer(rawInput?.cached_tokens), write = integer(rawInput?.cache_write_tokens);
  const reasoning = integer(rawOutput?.reasoning_tokens);
  const rawSplit = rawInput?.cache_write_tokens_details;
  const split = record(rawSplit), short = integer(split?.ttl_30m_tokens), long = integer(split?.ttl_12h_tokens);
  const explicitNonReasoning = integer(source?.non_reasoning_output_tokens);
  const writesMatch = (rawInput?.cache_write_tokens == null || write !== null) &&
    (rawSplit == null || (write !== null && short !== null && long !== null && short + long === write));
  const nonReasoning = output !== null && reasoning !== null && reasoning <= output ? output - reasoning : null;
  const complete = input !== null && output !== null && total !== null && input + output === total &&
    cached !== null && cached <= input && (write ?? 0) <= input - cached && nonReasoning !== null &&
    (source?.non_reasoning_output_tokens == null || explicitNonReasoning === nonReasoning) && writesMatch && budget.left >= 0;
  const reportedUsage: Fields = {};
  function normalize(target: Fields, key: string, reported: number | null) {
    target[key] = complete ? reported : null;
    if (complete || reported === null) return;
    const reportedKey = `reported_${key}`;
    if (Object.hasOwn(target, reportedKey)) reportedUsage[key] = reported;
    else target[reportedKey] = reported;
  }
  if (usage) {
    normalize(usage, "input_tokens", input);
    normalize(usage, "output_tokens", output);
    normalize(usage, "total_tokens", total);
    const inputDetails = record(usage.input_tokens_details), outputDetails = record(usage.output_tokens_details);
    usage.input_tokens_details = inputDetails ?? null;
    usage.output_tokens_details = outputDetails ?? null;
    if (inputDetails) {
      normalize(inputDetails, "cached_tokens", cached);
      if (rawInput?.cache_write_tokens != null || rawSplit != null) {
        normalize(inputDetails, "cache_write_tokens", write);
      }
      const splitDetails = record(inputDetails.cache_write_tokens_details);
      if (splitDetails) {
        normalize(splitDetails, "ttl_30m_tokens", short);
        normalize(splitDetails, "ttl_12h_tokens", long);
      } else if (rawSplit != null) {
        inputDetails.cache_write_tokens_details = null;
      }
    }
    if (outputDetails) normalize(outputDetails, "reasoning_tokens", reasoning);
    normalize(usage, "non_reasoning_output_tokens", explicitNonReasoning);
    if (complete) usage.non_reasoning_output_tokens ??= nonReasoning;
    usage.non_reasoning_output_tokens_source = complete ? explicitNonReasoning === null ? "derived" : "reported" : null;
  }
  return { usage, usage_known: Boolean(source), usage_complete: complete,
    ...(Object.keys(reportedUsage).length ? { reported_usage: reportedUsage } : {}),
    ...(budget.left < 0 ? { usage_fields_omitted: true } : {}) };
}

type OutputItem = { type: string | null; status: string | null; bytes: number; text: number; refusal: number; done: boolean };
const outputItem = (): OutputItem => ({ type: null, status: null, bytes: 0, text: 0, refusal: 0, done: false });
const textBytes = (value: unknown) => typeof value === "string" ? bytes(value) : 0;

function itemFields(raw: unknown): OutputItem {
  const item = record(raw);
  const out = outputItem();
  out.type = safeString(item?.type);
  out.status = safeString(item?.status);
  out.bytes = textBytes(item?.arguments) + textBytes(item?.encrypted_content) + textBytes(item?.input);
  for (const part of list(item?.content) ?? []) {
    const content = record(part);
    const text = textBytes(content?.text), refusal = textBytes(content?.refusal);
    if (content?.type === "output_text") out.text += text;
    if (content?.type === "refusal") out.refusal += refusal;
    out.bytes += text + refusal;
  }
  for (const part of list(item?.summary) ?? []) out.bytes += textBytes(record(part)?.text);
  return out;
}

export function modelOutput() {
  const items = new Map<number, OutputItem>();
  let full: OutputItem[] | undefined;
  let fullCount: number | undefined;
  let truncated = false;
  return {
    replace(output: unknown) {
      const array = list(output);
      if (array) {
        fullCount = array.length;
        full = array.slice(0, 512).map(itemFields);
        truncated = array.length > full.length;
      }
    },
    event(raw: unknown) {
      const event = record(raw);
      const index = integer(event?.output_index);
      if (index === null || !event) return;
      if (!items.has(index) && items.size >= 512) { truncated = true; return; }
      if (event.type === "response.output_item.done") { items.set(index, { ...itemFields(event.item), done: true }); return; }
      const item = items.get(index) ?? outputItem();
      if (item.done) return;
      if (event.type === "response.output_item.added") {
        items.set(index, itemFields(event.item));
        return;
      }
      const size = textBytes(event.delta);
      switch (event.type) {
        case "response.output_text.delta": item.type ??= "message"; item.text += size; break;
        case "response.refusal.delta": item.type ??= "message"; item.refusal += size; break;
        case "response.function_call_arguments.delta": item.type ??= "function_call"; break;
        case "response.reasoning_text.delta":
        case "response.reasoning_summary_text.delta": item.type ??= "reasoning"; break;
        default: return;
      }
      item.bytes += size;
      items.set(index, item);
    },
    fields(): Fields {
      if (!full && items.size === 0) return { output_item_count: null, output_item_types: null, output_item_statuses: null, output_bytes: null };
      const types: Fields = Object.create(null), statuses: Fields = Object.create(null);
      const sizes: Fields = Object.assign(Object.create(null), { output_text: 0, message: 0, function_call: 0, reasoning: 0, compaction: 0, refusal: 0 });
      for (const item of full ?? items.values()) {
        increment(types, item.type);
        increment(statuses, item.status);
        increment(sizes, item.type, item.bytes);
        increment(sizes, "output_text", item.text);
        increment(sizes, "refusal", item.refusal);
      }
      return { output_item_count: fullCount ?? items.size, output_item_types: types, output_item_statuses: statuses,
        output_bytes: sizes, output_scan_truncated: truncated };
    },
  };
}

export function modelResponse(raw: unknown, status: number | null): Fields {
  const source = record(raw);
  const error = record(source?.error);
  const id = safeString(source?.id, 128);
  const budget = { left: 2048 };
  const usage = modelUsage(source?.usage ?? error?.usage, budget);
  return {
    response: { ...controls(source, budget), model: safeString(source?.model), service_tier: safeString(source?.service_tier), ...tools(source?.tools) },
    response_id: id, has_response_id: source ? Boolean(source.id) : null,
    response_status: safeString(source?.status), incomplete_reason: safeString(record(source?.incomplete_details)?.reason),
    ...usage,
    error: { code: safeString(error?.code ?? source?.code), type: safeString(error?.type ?? source?.type),
      message: status !== null && status >= 400 ? `Upstream HTTP ${status}` : null },
  };
}
