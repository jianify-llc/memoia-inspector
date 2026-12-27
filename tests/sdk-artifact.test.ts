import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, renameSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const script = resolve(__dirname, "../scripts/check-memoia-sdk.ts");
const root = resolve(__dirname, "..");
const dependency: string = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).dependencies["@jianify/memoia"];

describe("frozen SDK artifact identity check", () => {
  it("accepts the installed package only when it matches the vendored artifact", () => {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", script], { cwd: root, encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/SDK 0\.13\.0: OpenAPI sha256 [a-f0-9]{64}/);
  });

  it("rejects a dependency pointing outside the reviewed fixed SDK artifact", () => {
    const fixture = mkdtempSync(resolve(tmpdir(), "inspector-sdk-check-"));
    try {
      mkdirSync(resolve(fixture, "scripts"));
      copyFileSync(script, resolve(fixture, "scripts/check-memoia-sdk.ts"));
      writeFileSync(resolve(fixture, "package.json"), JSON.stringify({ dependencies: { "@jianify/memoia": "file:unreviewed.tgz" } }));
      const result = spawnSync(process.execPath, ["--experimental-strip-types", resolve(fixture, "scripts/check-memoia-sdk.ts")], { encoding: "utf8" });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("reviewed fixed SDK tarball");
    } finally { rmSync(fixture, { recursive: true }); }
  });

  const fixture = (change: (dir: string, archive: string, installed: string) => void) => {
    const dir = mkdtempSync(resolve(tmpdir(), "inspector-sdk-"));
    try {
      const archive = resolve(dir, dependency.slice(5));
      const installed = resolve(dir, "node_modules/@jianify/memoia");
      mkdirSync(resolve(dir, "scripts"));
      mkdirSync(resolve(dir, "vendor"));
      mkdirSync(installed, { recursive: true });
      copyFileSync(script, resolve(dir, "scripts/check-memoia-sdk.ts"));
      copyFileSync(resolve(root, "package.json"), resolve(dir, "package.json"));
      copyFileSync(resolve(root, dependency.slice(5)), archive);
      execFileSync("tar", ["-xzf", archive, "--strip-components=1", "-C", installed]);
      change(dir, archive, installed);
      const result = spawnSync(process.execPath, ["--experimental-strip-types", resolve(dir, "scripts/check-memoia-sdk.ts")], { encoding: "utf8" });
      expect(result.status).not.toBe(0);
      return result.stderr;
    } finally { rmSync(dir, { recursive: true }); }
  };

  it.each([
    ["version", "SDK protocol/version"],
    ["digest", "SDK protocol/version"],
    ["old declarations", "SDK client declarations"],
    ["other bytes", "tarball SHA-256 mismatch"],
  ])("rejects a matching package and installation with altered %s", (change, reason) => {
    const stderr = fixture((dir, archive, installed) => {
      const payload = resolve(dir, "package");
      renameSync(installed, payload);
      const manifest = resolve(payload, "src/generated/manifest.json");
      const types = resolve(payload, "dist/client.d.ts");
      if (change === "old declarations") {
        writeFileSync(types, readFileSync(types, "utf8").replaceAll("/sources/detail/by-id", "/sources/{source_id}"));
      } else if (change === "other bytes") {
        writeFileSync(resolve(payload, "README.md"), "unreviewed");
      } else {
        const original = JSON.parse(readFileSync(manifest, "utf8"));
        expect(original.sdkVersion).toBe("0.13.0");
        if (change === "version") original.sdkVersion = "0.12.0";
        else original.openapiSha256 = "a".repeat(64);
        writeFileSync(manifest, JSON.stringify(original));
      }
      execFileSync("tar", ["-czf", archive, "-C", dir, "package"]);
      renameSync(payload, installed);
    });
    expect(stderr).toContain(reason);
  });

  it.each(["dist/index.js", "dist/generated/openapi.js", "dist/generated/validators.d.ts", "LICENSE", "NOTICE",
    "THIRD_PARTY_NOTICES", "LICENSES/Apache-2.0-Memobase.txt"])("rejects an empty installed %s", path => {
    expect(fixture((_dir, _archive, installed) => writeFileSync(resolve(installed, path), "")))
      .toContain(`Installed SDK does not match frozen tarball: ${path}`);
  });
  it("rejects a missing installed entry", () => {
    expect(fixture((dir, _archive, installed) => renameSync(resolve(installed, "dist/index.js"), resolve(dir, "missing"))))
      .toContain("dist/index.js");
  });
});
