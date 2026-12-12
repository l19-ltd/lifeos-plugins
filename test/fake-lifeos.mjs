// Stand-in for `lifeos plugin validate --path DIR` in tests. The real validator runs in CI.
// It reads plugin.manifest.json, and reports the adapter command and the hash of each file under adapter/.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[process.argv.indexOf("--path") + 1];
const manifest = JSON.parse(readFileSync(join(dir, "plugin.manifest.json"), "utf8"));
let adapter = null;
if (manifest.dataAdapter) {
  const files = existsSync(join(dir, "adapter")) ? readdirSync(join(dir, "adapter")).sort() : [];
  adapter = {
    command: [manifest.dataAdapter.interpreter, manifest.dataAdapter.cmd],
    files: files.map((f) => ({ path: `adapter/${f}`, sha256: createHash("sha256").update(readFileSync(join(dir, "adapter", f))).digest("hex") })),
  };
}
console.log(JSON.stringify({ ok: true, id: manifest.id, version: manifest.version, adapter }));
