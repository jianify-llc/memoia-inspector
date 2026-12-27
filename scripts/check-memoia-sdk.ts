import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";

const root = resolve(import.meta.dirname, "..");
const inspector = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const dependency = inspector.dependencies["@jianify/memoia"];
if (dependency !== "file:vendor/jianify-memoia-0.13.0-c08cb8e97d33.tgz") throw new Error("Inspector requires the reviewed fixed SDK tarball");
const tarball = resolve(root, dependency.slice(5));
const packed = (path: string) => execFileSync("tar", ["-xOf", tarball, `package/${path}`], { maxBuffer: 8 * 1024 * 1024 });
const packageInfo = JSON.parse(packed("package.json").toString());
const manifest = JSON.parse(packed("src/generated/manifest.json").toString());
if (packageInfo.name !== "@jianify/memoia" || packageInfo.version !== "0.13.0" || manifest.sdkVersion !== "0.13.0" || manifest.openapiSha256 !== "e966db3ee29d119701bcfba02d22c9be6d34a9c6fec2dc1f61b1e5fa392bcf30") {
  throw new Error("Unreviewed or missing SDK protocol/version identity");
}
// Memoia 01357e59 switched the declarations to query routes without changing the OpenAPI digest.
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
if (sha256(packed("dist/client.d.ts")) !== "2eba3a257f6d1b45d0bd403520047733024b461456ad3b0861def26d8b702d48") {
  throw new Error("Unreviewed SDK client declarations");
}
if (sha256(readFileSync(tarball)) !== "c08cb8e97d33a23c895088d2b7031e60ce4ded38cb25541d843cb1b21612a6ba") {
  throw new Error("SDK tarball SHA-256 mismatch");
}
const sdkRoot = resolve(dirname(fileURLToPath(import.meta.resolve("@jianify/memoia"))), "..");
for (const path of [
  "package.json", "dist/client.js", "dist/client.d.ts", "dist/index.js", "dist/index.d.ts",
  "dist/generated/openapi.js", "dist/generated/openapi.d.ts", "dist/generated/validators.js",
  "dist/generated/validators.d.ts", "src/generated/manifest.json", "LICENSE", "NOTICE",
  "THIRD_PARTY_NOTICES", "LICENSES/Apache-2.0-Memobase.txt",
]) {
  const installed = readFileSync(resolve(sdkRoot, path));
  if (!installed.length || !installed.equals(packed(path))) throw new Error(`Installed SDK does not match frozen tarball: ${path}`);
}
console.log(`SDK ${packageInfo.version}: OpenAPI sha256 ${manifest.openapiSha256}`);
