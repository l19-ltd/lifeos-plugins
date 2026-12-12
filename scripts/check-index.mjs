#!/usr/bin/env node
// Checks the entries of index.json that changed against a base revision.
// Usage: node scripts/check-index.mjs --base <git rev> --lifeos "<command that runs the lifeos CLI>" [--index index.json]
// Env: ASSET_BASE replaces https://github.com (the tests point it at a local server).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    }
  }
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
      execFileSync("unzip", ["-q", zipPath, "-d", dir], { stdio: "pipe" });
    } catch {
      return `${entry.id}: the asset is not a readable zip`;
    }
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
  if (!lifeos.length) { console.error("--lifeos is required"); process.exit(2); }
  const next = JSON.parse(readFileSync(indexPath, "utf8"));
  let prev = null;
  if (base) {
    try { prev = JSON.parse(execFileSync("git", ["show", `${base}:${indexPath}`], { encoding: "utf8" })); } catch { prev = null; }
  }
  const shape = checkShape(next);
  if (shape) { console.error(`FAIL ${shape}`); process.exit(1); }
  const changed = changedEntries(prev, next);
  console.log(`${changed.length} changed entr${changed.length === 1 ? "y" : "ies"}`);
  let failed = 0;
  for (const e of changed) {
    const err = await checkEntry(e, { lifeos, assetBase: process.env.ASSET_BASE || undefined });
    if (err) { failed++; console.error(`FAIL ${err}`); } else console.log(`ok   ${e.id} ${e.version}`);
  }
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
