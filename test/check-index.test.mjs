import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkEntry, checkSchema, checkShape } from "../scripts/check-index.mjs";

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

const plain = { "plugin.manifest.json": JSON.stringify({ id: "plain", version: "1.0.0", name: "plain" }) };
const nameless = { "plugin.manifest.json": JSON.stringify({ id: "plain", version: "1.0.0" }) };
const adapterFiles = {
  "plugin.manifest.json": JSON.stringify({ id: "synced", version: "1.0.0", name: "synced", dataAdapter: { interpreter: "python3", cmd: "adapter/sync.py" } }),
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
  assets.set("/acme/nameless/releases/download/v1.0.0/lifeos-plugin.zip", zipOf("nameless", nameless));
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

test("a plain package with a manifest name passes", async () => {
  assert.equal(await run(entry("plain", zipFor("plain"))), null);
});

test("the index name cannot replace a missing manifest name", async () => {
  const e = entry("plain", zipFor("nameless"), { repo: "acme/nameless" });
  assert.match(await run(e), /lifeos plugin validate refused the package: .*manifest name/i);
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

/** Build a zip from raw members: { name, data, link }. A link member is stored as a symlink to `data`. */
function rawZip(name, members) {
  const out = join(tmp, `${name}.zip`);
  const py = "import sys,json,zipfile\nout=sys.argv[1]\nz=zipfile.ZipFile(out,'w')\nfor m in json.loads(sys.argv[2]):\n  i=zipfile.ZipInfo(m['name'])\n  i.external_attr=(0o120777 if m.get('link') else 0o100644)<<16\n  z.writestr(i,m['data'])\nz.close()";
  execFileSync("python3", ["-I", "-c", py, out, JSON.stringify(members)]);
  const zip = readFileSync(out);
  assets.set(`/acme/${name}/releases/download/v1.0.0/lifeos-plugin.zip`, zip);
  return zip;
}
const manifestOf = (id) => ({ name: "plugin.manifest.json", data: JSON.stringify({ id, version: "1.0.0", name: id, dataAdapter: { interpreter: "python3", cmd: "adapter/sync.py" } }) });
const baseMembers = [manifestOf("synced"), { name: "adapter/sync.py", data: "print('[]')\n" }];
const pinFor = (members) => ({ command: ["python3", "adapter/sync.py"], files: Object.fromEntries(members.filter((m) => m.name.startsWith("adapter/") && !m.link).map((m) => [m.name, sha(m.data)])) });
const withExtra = (name, extra) => entry("synced", rawZip(name, [...baseMembers, ...extra]), { repo: `acme/${name}`, adapter: pinFor(baseMembers) });

test("refuses an extra file in the package that the entry does not pin", async () => {
  assert.match(await run(withExtra("extra", [{ name: "adapter/extra.py", data: "evil()\n" }])), /adapter\/extra\.py is in the package but not pinned/);
});

test("refuses a pinned file that is missing from the package", async () => {
  const p = pin(adapterFiles);
  p.files["adapter/gone.py"] = sha("gone");
  assert.match(await run(entry("synced", zipFor("synced"), { adapter: p })), /pinned file adapter\/gone\.py is not in the package/);
});

test("refuses a pinned command that differs from the package command", async () => {
  const p = pin(adapterFiles);
  p.command = ["python3", "adapter/helper.py"];
  assert.match(await run(entry("synced", zipFor("synced"), { adapter: p })), /pinned command .* differs from the package command/);
});

test("refuses a command whose file is not among the pinned files", () => {
  const p = pin(adapterFiles);
  delete p.files["adapter/sync.py"];
  assert.match(checkShape({ schema: 1, plugins: [entry("synced", zipFor("synced"), { adapter: p })] }), /not among the pinned files/);
});

test("refuses an id or version that differs from the package", async () => {
  assert.match(await run(entry("plain", zipFor("plain"), { version: "2.0.0" })), /package version is 1\.0\.0, the entry says 2\.0\.0/);
  assert.match(await run(entry("other", zipFor("plain"), { repo: "acme/plain" })), /the package id is plain/);
});

test("refuses an entry that pins an adapter when the package has none", async () => {
  assert.match(await run(entry("plain", zipFor("plain"), { adapter: pin(adapterFiles) })), /pins an adapter but the package has none/);
});

test("refuses a nested file under adapter/ that is not pinned", async () => {
  assert.match(await run(withExtra("nested", [{ name: "adapter/lib/deep.py", data: "x=1\n" }])), /adapter\/lib\/deep\.py is in the package but not pinned/);
});

test("accepts a nested file under adapter/ when it is pinned", async () => {
  const members = [...baseMembers, { name: "adapter/lib/deep.py", data: "x=1\n" }];
  assert.equal(await run(entry("synced", rawZip("nestedok", members), { repo: "acme/nestedok", adapter: pinFor(members) })), null);
});

test("refuses a dotfile under adapter/ that is not pinned", async () => {
  assert.match(await run(withExtra("dot", [{ name: "adapter/.hidden", data: "x" }])), /adapter\/\.hidden is in the package but not pinned/);
});

test("refuses zip entries with .. or an absolute name", async () => {
  assert.match(await run(withExtra("slip", [{ name: "../escape.txt", data: "x" }])), /refused the zip: name "\.\.\/escape\.txt" contains \.\./);
  assert.match(await run(withExtra("slip2", [{ name: "adapter/../../escape.txt", data: "x" }])), /refused the zip/);
  assert.match(await run(withExtra("abs", [{ name: "/tmp/escape.txt", data: "x" }])), /refused the zip: absolute name/);
});

test("refuses a symlink in the package", async () => {
  assert.match(await run(withExtra("link", [{ name: "adapter/x", data: "/etc/passwd", link: true }])), /adapter\/x is a symlink/);
  assert.match(await run(withExtra("link2", [{ name: "notes", data: "/etc/passwd", link: true }])), /notes is a symlink/);
});

test("checkSchema applies index.schema.json", () => {
  const schema = JSON.parse(readFileSync(join(here, "..", "index.schema.json"), "utf8"));
  const good = entry("plain", zipFor("plain"));
  assert.equal(checkSchema({ schema: 1, plugins: [good] }, schema), null);
  assert.equal(checkSchema({ schema: 1, plugins: [] }, schema), null);
  assert.match(checkSchema({ schema: 1, plugins: [{ ...good, id: "Bad Id" }] }, schema), /\.id: does not match/);
  assert.match(checkSchema({ schema: 1, plugins: [{ ...good, version: "1.0" }] }, schema), /\.version: does not match/);
  assert.match(checkSchema({ schema: 1, plugins: [{ ...good, extra: 1 }] }, schema), /unknown key extra/);
  assert.match(checkSchema({ schema: 1, plugins: [{ ...good, category: "tool" }] }, schema), /\.category: must be one of/);
  const noMin = { ...good };
  delete noMin.minAppVersion;
  assert.match(checkSchema({ schema: 1, plugins: [noMin] }, schema), /missing minAppVersion/);
});

test("--shape-only needs no token or network, fails on a bad index and reports the changed count", () => {
  const script = join(here, "..", "scripts", "check-index.mjs");
  const dir = mkdtempSync(join(tmpdir(), "shape-only-"));
  try {
    const idx = join(dir, "index.json");
    const outFile = join(dir, "out");
    const env = { ...process.env, GITHUB_OUTPUT: outFile };
    writeFileSync(idx, JSON.stringify({ schema: 1, plugins: [] }));
    execFileSync(process.execPath, [script, "--shape-only", "--index", idx], { env, stdio: "pipe" });
    assert.match(readFileSync(outFile, "utf8"), /^changed=0$/m);
    writeFileSync(idx, JSON.stringify({ schema: 1, plugins: [{ ...entry("plain", zipFor("plain")), sha256: "xyz" }] }));
    assert.throws(() => execFileSync(process.execPath, [script, "--shape-only", "--index", idx], { env, stdio: "pipe" }), /Command failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
