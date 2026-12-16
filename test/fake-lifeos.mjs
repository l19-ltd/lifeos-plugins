// Stand-in for `lifeos plugin validate --path DIR` in tests. The real validator runs in CI.
// It reads plugin.manifest.json, and reports the adapter command and the hash of each file under adapter/, recursively.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[process.argv.indexOf("--path") + 1];
const manifest = JSON.parse(readFileSync(join(dir, "plugin.manifest.json"), "utf8"));

if (typeof manifest.name !== "string" || !manifest.name.trim()) {
  console.log(JSON.stringify({ ok: false, error: "Missing manifest name" }));
  process.exit(1);
}

const list = (rel) => readdirSync(join(dir, rel)).sort().flatMap((f) => {
  const r = `${rel}/${f}`;
  return statSync(join(dir, r)).isDirectory() ? list(r) : [r];
});

let adapter = null;
if (manifest.dataAdapter) {
  const files = existsSync(join(dir, "adapter")) ? list("adapter") : [];
  adapter = {
    command: [manifest.dataAdapter.interpreter, manifest.dataAdapter.cmd],
    files: files.map((p) => ({ path: p, sha256: createHash("sha256").update(readFileSync(join(dir, p))).digest("hex") })),
  };
}
console.log(JSON.stringify({ ok: true, id: manifest.id, version: manifest.version, adapter }));
