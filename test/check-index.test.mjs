import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkEntry, checkShape } from "../scripts/check-index.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const lifeos = [process.execPath, join(here, "fake-lifeos.mjs")];
const sha = (b) => createHash("sha256").update(b).digest("hex");

let tmp, server, assetBase;
const assets = new Map();

/** Build a zip of `files` (path to text) with python3's zipfile. Returns the bytes. */
function zipOf(name, files) {
  const src = join(tmp, `src-${name}`);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(src, p)), { recursive: true });
    writeFileSync(join(src, p), text);
  }
  const out = join(tmp, `${name}.zip`);
  const py = "import sys,os,zipfile\nsrc,out=sys.argv[1:3]\nz=zipfile.ZipFile(out,'w')\nfor r,_,fs in os.walk(src):\n  for f in fs:\n    p=os.path.join(r,f); z.write(p,os.path.relpath(p,src))\nz.close()";
  execFileSync("python3", ["-I", "-c", py, src, out]);
  return readFileSync(out);
}

const plain = { "plugin.manifest.json": JSON.stringify({ id: "plain", version: "1.0.0" }) };
const adapterFiles = {
  "plugin.manifest.json": JSON.stringify({ id: "synced", version: "1.0.0", dataAdapter: { interpreter: "python3", cmd: "adapter/sync.py" } }),
  "adapter/sync.py": "print('[]')\n",
  "adapter/helper.py": "X = 1\n",
};

const entry = (id, zip, extra = {}) => ({
  id, repo: `acme/${id}`, version: "1.0.0", tag: "v1.0.0", sha256: sha(zip),
  category: "plugin", name: id, description: "d", minAppVersion: "0.15.0", permissions: "p", ...extra,
});
const pin = (files) => ({ command: ["python3", "adapter/sync.py"], files: Object.fromEntries(Object.entries(files).filter(([p]) => p.startsWith("adapter/")).map(([p, t]) => [p, sha(t)])) });

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "check-index-test-"));
  assets.set("/acme/plain/releases/download/v1.0.0/lifeos-plugin.zip", zipOf("plain", plain));
  assets.set("/acme/synced/releases/download/v1.0.0/lifeos-plugin.zip", zipOf("synced", adapterFiles));
  server = createServer((req, res) => {
    const body = assets.get(req.url);
    if (!body) { res.statusCode = 404; res.end(); return; }
    res.end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  assetBase = `http://127.0.0.1:${server.address().port}`;
});

after(() => { server.close(); rmSync(tmp, { recursive: true, force: true }); });

const run = (e) => checkEntry(e, { lifeos, assetBase });
const zipFor = (id) => assets.get(`/acme/${id}/releases/download/v1.0.0/lifeos-plugin.zip`);

test("a good entry passes", async () => {
  assert.equal(await run(entry("plain", zipFor("plain"))), null);
});

test("a good adapter entry with its command and files pinned passes", async () => {
  const e = entry("synced", zipFor("synced"), { adapter: pin(adapterFiles) });
  assert.equal(checkShape({ schema: 1, plugins: [e] }), null);
  assert.equal(await run(e), null);
});

test("refuses a bad asset hash", async () => {
  const e = entry("plain", zipFor("plain"), { sha256: "0".repeat(64) });
  assert.match(await run(e), /does not match the entry/);
});

test("refuses an adapter with no pinned command", async () => {
  const e = entry("synced", zipFor("synced"));
  assert.match(await run(e), /pins no command line or files/);
  const noCmd = entry("synced", zipFor("synced"), { adapter: { files: pin(adapterFiles).files } });
  assert.match(checkShape({ schema: 1, plugins: [noCmd] }), /no pinned command line/);
});

test("refuses an adapter whose command file differs from its pinned hash", async () => {
  const p = pin(adapterFiles);
  p.files["adapter/sync.py"] = sha("something else");
  assert.match(await run(entry("synced", zipFor("synced"), { adapter: p })), /adapter\/sync\.py differs from its pinned hash/);
});
