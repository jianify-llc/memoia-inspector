import { MemoiaClient, MemoiaError } from "@jianify/memoia";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const id = "11111111-1111-4111-8111-111111111111";
const source = {
  source_id: "dialog-1", legacy: false, message_ids: ["1"], deleted_message_ids: [],
  created_at: "2026-01-01T00:00:00Z", blobs: [],
  next_message_offset: null, next_blob_offset: null, next_evidence_offset: null,
  evidence: [{ fact_id: id, blob_id: id, content: "Likes chess", topic: "interest", sub_topic: "hobby",
    certainty: "asserted", revision: 3,
    support_groups: [["1"]], fact_time: { start: "2026-01-01", end: "2026-01-01", precision: "day", evidence: [{ message_id: "1", expression: "today" }] },
    source_messages: [{ message_id: "1", recorded_at: "2026-01-01T00:00:00Z", time_zone: null }] }],
};

describe("actual frozen SDK and current source evidence contract", () => {
  it("accepts fact time and nullable source timezone without dropping provenance", async () => {
    const client = new MemoiaClient({ baseUrl: "https://fixture.invalid", apiKey: "fixture-only",
      fetch: async () => Response.json(source) });
    expect(await client.getSource(id, source.source_id)).toEqual(source);
  });

  it("still rejects malformed evidence instead of relaxing the SDK schema", async () => {
    const malformed = structuredClone(source);
    malformed.evidence[0].source_messages[0].recorded_at = "not-a-time";
    const client = new MemoiaClient({ baseUrl: "https://fixture.invalid", apiKey: "fixture-only",
      fetch: async () => Response.json(malformed) });
    await expect(client.getSource(id, source.source_id)).rejects.toBeInstanceOf(MemoiaError);
  });

  it("rejects missing certainty or revision before evidence can enter the correction form", async () => {
    for (const field of ["certainty", "revision"] as const) {
      const malformed = JSON.parse(JSON.stringify(source));
      delete malformed.evidence[0][field];
      const client = new MemoiaClient({ baseUrl: "https://fixture.invalid", apiKey: "fixture-only",
        fetch: async () => Response.json(malformed) });
      await expect(client.getSource(id, source.source_id)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });

  it("copies the dependency artifact into the Docker deps stage before frozen installation", () => {
    const dockerfile = readFileSync(resolve(__dirname, "../Dockerfile"), "utf8");
    const copy = dockerfile.indexOf("COPY vendor/ ./vendor/");
    expect(copy).toBeGreaterThan(0);
    expect(dockerfile.indexOf("RUN pnpm install --frozen-lockfile")).toBeGreaterThan(copy);
  });

  it("copies the SDK license bundle intact into the runner, including the Apache license", () => {
    const dockerfile = readFileSync(resolve(__dirname, "../Dockerfile"), "utf8");
    const target = "LICENSES/jianify-memoia-0.13.0";
    const deps = dockerfile.split("FROM base AS deps")[1].split("FROM base AS builder")[0];
    const runner = dockerfile.split(" AS runner")[1];
    expect(runner).toContain(`COPY --from=deps /app/${target} ./${target}/`);
    const source = resolve(__dirname, "../node_modules/@jianify/memoia");
    const output = mkdtempSync(resolve(tmpdir(), "sdk-license-"));
    try {
      const args = deps.split("&& cp ")[1].replaceAll("\\", "").trim().split(/\s+/);
      expect(args.shift()).toBe("-RL");
      expect(args.pop()).toBe(`/app/${target}/`);
      const files = args.map(arg => arg.replace("/app/node_modules/@jianify/memoia", source));
      execFileSync("cp", ["-RL", ...files, output]);
      const intact = (name: string) => {
        const bytes = readFileSync(resolve(output, name));
        return bytes.length > 0 && bytes.equals(readFileSync(resolve(source, name)));
      };
      for (const name of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES", "LICENSES/Apache-2.0-Memobase.txt"]) {
        expect(intact(name)).toBe(true);
        writeFileSync(resolve(output, name), "");
        expect(intact(name)).toBe(false);
      }
    } finally { rmSync(output, { recursive: true }); }
  });
});
