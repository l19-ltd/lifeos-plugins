#!/usr/bin/env node
// Checks the entries of index.json that changed against a base revision.
// Usage: node scripts/check-index.mjs --base <git rev> (--shape-only | --lifeos "<command that runs the lifeos CLI>") [--index index.json]
// --shape-only runs the schema and shape checks and counts changed entries (written to $GITHUB_OUTPUT as changed=N).
// It needs no token and no network.
// Env: ASSET_BASE replaces https://github.com (the tests point it at a local server).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SHA = /^[0-9a-f]{64}$/;
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Entries of `next` that are new or differ from the same id in `prev`. */
export function changedEntries(prev, next) {
  const old = new Map((prev?.plugins ?? []).map((p) => [p.id, JSON.stringify(p)]));
  return (next.plugins ?? []).filter((p) => old.get(p.id) !== JSON.stringify(p));
}

/** The shape rules of index.schema.json that the checks rely on. Returns an error text or null. */
export function checkShape(index) {
  if (!index || index.schema !== 1 || !Array.isArray(index.plugins)) return "index.json needs schema 1 and a plugins array";
  const ids = new Set();
  for (const e of index.plugins) {
    if (ids.has(e.id)) return `${e.id}: listed twice`;
    ids.add(e.id);
    if (!SHA.test(e.sha256 ?? "")) return `${e.id}: sha256 must be 64 lowercase hex characters`;
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(e.repo ?? "")) return `${e.id}: repo must be owner/repo`;
    if (!/^[A-Za-z0-9._-]+$/.test(e.tag ?? "")) return `${e.id}: bad tag`;
    if (e.adapter !== undefined) {
      const a = e.adapter;
      if (!Array.isArray(a.command) || a.command.length < 2 || a.command.some((x) => typeof x !== "string")) return `${e.id}: adapter has no pinned command line`;
      if (!a.files || typeof a.files !== "object" || !Object.keys(a.files).length) return `${e.id}: adapter pins no files`;
      for (const [p, h] of Object.entries(a.files)) if (!SHA.test(h)) return `${e.id}: adapter file ${p} has a bad hash`;
      if (!(a.command[1] in a.files)) return `${e.id}: the command's file ${a.command[1]} is not among the pinned files`;
    }
  }
  return null;
}

/** Validate `value` against the subset of JSON Schema that index.schema.json uses. Returns an error text or null. */
export function checkSchema(value, schema, root = schema, at = "index.json") {
  if (schema.$ref) {
    const target = schema.$ref.replace(/^#\//, "").split("/").reduce((o, k) => o?.[k], root);
    if (!target) return `${at}: unresolved schema reference ${schema.$ref}`;
    return checkSchema(value, target, root, at);
  }
  if ("const" in schema && value !== schema.const) return `${at}: must be ${JSON.stringify(schema.const)}`;
  if (schema.enum && !schema.enum.includes(value)) return `${at}: must be one of ${schema.enum.join(", ")}`;
  if (schema.type) {
    const kind = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
    if (kind !== schema.type) return `${at}: must be ${schema.type}`;
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${at}: too short`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${at}: too long`;
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return `${at}: does not match ${schema.pattern}`;
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${at}: needs at least ${schema.minItems} items`;
    if (schema.items) for (const [i, v] of value.entries()) { const e = checkSchema(v, schema.items, root, `${at}[${i}]`); if (e) return e; }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) return `${at}: needs at least ${schema.minProperties} properties`;
    for (const k of schema.required ?? []) if (!(k in value)) return `${at}: missing ${k}`;
    for (const k of keys) {
      if (schema.propertyNames) { const e = checkSchema(k, schema.propertyNames, root, `${at} key ${JSON.stringify(k)}`); if (e) return e; }
      const sub = schema.properties?.[k];
      if (sub) { const e = checkSchema(value[k], sub, root, `${at}.${k}`); if (e) return e; }
      else if (schema.additionalProperties === false) return `${at}: unknown key ${k}`;
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object") { const e = checkSchema(value[k], schema.additionalProperties, root, `${at}.${k}`); if (e) return e; }
    }
  }
  return null;
}

/** Every regular file under `dir/adapter`, recursively, as "adapter/..." to sha256. Refuses symlinks and other non-files. */
export function hashAdapterTree(dir) {
  const files = {};
  const walk = (abs, rel) => {
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return `${rel} is a symlink`;
    if (st.isDirectory()) {
      for (const name of readdirSync(abs).sort()) { const e = walk(join(abs, name), `${rel}/${name}`); if (e) return e; }
      return null;
    }
    if (!st.isFile()) return `${rel} is not a regular file`;
    files[rel] = sha256(readFileSync(abs));
    return null;
  };
  try { lstatSync(join(dir, "adapter")); } catch { return { files: null }; }
  const error = walk(join(dir, "adapter"), "adapter");
  return error ? { error } : { files };
}

/** Refuse symlinks and special files anywhere in the extracted package. Returns an error text or null. */
export function findLink(dir, rel = "") {
  for (const name of readdirSync(join(dir, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(dir, r));
    if (st.isSymbolicLink()) return `${r} is a symlink`;
    if (st.isDirectory()) { const e = findLink(dir, r); if (e) return e; }
    else if (!st.isFile()) return `${r} is not a regular file`;
  }
  return null;
}

/** Refuse zip entry names that are absolute or climb out with "..". Returns an error text or null. */
export function checkZipNames(names) {
  for (const n of names) {
    if (/^[\\/]/.test(n) || /^[A-Za-z]:/.test(n)) return `absolute name ${JSON.stringify(n)}`;
    if (n.split(/[\\/]/).includes("..")) return `name ${JSON.stringify(n)} contains ..`;
  }
  return null;
}

/** Compare the adapter files the checker hashed itself to the entry's pin. Returns an error text or null. */
export function checkOwnTree(entry, tree) {
  if (!tree) return entry.adapter ? `${entry.id}: the entry pins an adapter but the package has none` : null;
  if (!entry.adapter) return `${entry.id}: the package has an adapter but the entry pins no command line or files`;
  const pinned = entry.adapter.files;
  for (const [p, h] of Object.entries(pinned)) {
    if (!(p in tree)) return `${entry.id}: pinned file ${p} is not in the package`;
    if (tree[p] !== h) return `${entry.id}: ${p} differs from its pinned hash`;
  }
  for (const p of Object.keys(tree)) if (!(p in pinned)) return `${entry.id}: ${p} is in the package but not pinned`;
  return null;
}

/** Compare the entry's adapter pin to what validate reported for the package. Returns an error text or null. */
export function checkAdapterPin(entry, reported) {
  if (!reported) return entry.adapter ? `${entry.id}: the entry pins an adapter but the package has none` : null;
  if (!entry.adapter) return `${entry.id}: the package has an adapter but the entry pins no command line or files`;
  const want = JSON.stringify(reported.command);
  if (JSON.stringify(entry.adapter.command) !== want) return `${entry.id}: pinned command ${JSON.stringify(entry.adapter.command)} differs from the package command ${want}`;
  const have = new Map(reported.files.map((f) => [f.path, f.sha256]));
  for (const [p, h] of Object.entries(entry.adapter.files)) {
    if (!have.has(p)) return `${entry.id}: pinned file ${p} is not in the package`;
    if (have.get(p) !== h) return `${entry.id}: ${p} differs from its pinned hash`;
  }
  for (const p of have.keys()) if (!(p in entry.adapter.files)) return `${entry.id}: ${p} is in the package but not pinned`;
  return null;
}

/** Check one entry: download, hash, validate, adapter pin. Returns an error text or null. */
export async function checkEntry(entry, { lifeos, assetBase = "https://github.com" }) {
  const url = `${assetBase}/${entry.repo}/releases/download/${entry.tag}/lifeos-plugin.zip`;
  const res = await fetch(url);
  if (!res.ok) return `${entry.id}: download failed (${res.status}) from ${url}`;
  const zip = Buffer.from(await res.arrayBuffer());
  if (sha256(zip) !== entry.sha256) return `${entry.id}: asset sha256 ${sha256(zip)} does not match the entry's ${entry.sha256}`;
  const work = mkdtempSync(join(tmpdir(), "lifeos-index-"));
  try {
    const zipPath = join(work, "asset.zip");
    const dir = join(work, "pkg");
    writeFileSync(zipPath, zip);
    try {
      const names = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8", stdio: "pipe" }).split("\n").filter(Boolean);
      const bad = checkZipNames(names);
      if (bad) return `${entry.id}: refused the zip: ${bad}`;
      execFileSync("unzip", ["-q", zipPath, "-d", dir], { stdio: "pipe" });
    } catch {
      return `${entry.id}: the asset is not a readable zip`;
    }
    const link = findLink(dir);
    if (link) return `${entry.id}: refused the package: ${link}`;
    const tree = hashAdapterTree(dir);
    if (tree.error) return `${entry.id}: refused the package: ${tree.error}`;
    const own = checkOwnTree(entry, tree.files);
    if (own) return own;
    const [cmd, ...pre] = lifeos;
    let out;
    try {
      out = execFileSync(cmd, [...pre, "plugin", "validate", "--path", dir], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const text = String(e.stdout || e.stderr || e.message).trim().split("\n")[0];
      return `${entry.id}: lifeos plugin validate refused the package: ${text}`;
    }
    let r;
    try { r = JSON.parse(out); } catch { return `${entry.id}: lifeos plugin validate printed no JSON`; }
    if (!r.ok) return `${entry.id}: lifeos plugin validate refused the package: ${r.error}`;
    if (r.id !== entry.id) return `${entry.id}: the package id is ${r.id}`;
    if (r.version !== entry.version) return `${entry.id}: the package version is ${r.version}, the entry says ${entry.version}`;
    return checkAdapterPin(entry, r.adapter);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const get = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const indexPath = get("--index") ?? "index.json";
  const base = get("--base");
  const lifeos = (get("--lifeos") ?? "").split(" ").filter(Boolean);
  const shapeOnly = args.includes("--shape-only");
  if (!lifeos.length && !shapeOnly) { console.error("--lifeos is required (or --shape-only)"); process.exit(2); }
  const next = JSON.parse(readFileSync(indexPath, "utf8"));
  let prev = null;
  if (base) {
    try { prev = JSON.parse(execFileSync("git", ["show", `${base}:${indexPath}`], { encoding: "utf8" })); } catch { prev = null; }
  }
  const schema = checkSchema(next, JSON.parse(readFileSync(new URL("../index.schema.json", import.meta.url), "utf8")));
  if (schema) { console.error(`FAIL ${schema}`); process.exit(1); }
  const shape = checkShape(next);
  if (shape) { console.error(`FAIL ${shape}`); process.exit(1); }
  const changed = changedEntries(prev, next);
  console.log(`${changed.length} changed entr${changed.length === 1 ? "y" : "ies"}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed.length}\n`);
  if (shapeOnly) process.exit(0);
  let failed = 0;
  for (const e of changed) {
    const err = await checkEntry(e, { lifeos, assetBase: process.env.ASSET_BASE || undefined });
    if (err) { failed++; console.error(`FAIL ${err}`); } else console.log(`ok   ${e.id} ${e.version}`);
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
