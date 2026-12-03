import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import sharp from "sharp";
import {
  ROOT,
  SKILL_PREFIX,
  readReleaseManifest,
  skillFiles,
  sourceFiles,
  relative,
  unlistedTrackedFiles,
  isForbiddenPath,
} from "./files.mjs";
import { sha, VERSION } from "../skills/qa-workflow/scripts/lib/store.mjs";

const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|ico|wasm|node)$/i;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeUtf8Text(bytes, rel) {
  if (BINARY_EXT.test(rel) || bytes.includes(0)) return null;
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

export async function validate({ root = ROOT, checkGit = true } = {}) {
  const failures = [];
  const { sourceRel, skillRel } = readReleaseManifest(root);
  if (checkGit) {
    for (const rel of unlistedTrackedFiles(root))
      failures.push({
        file: rel,
        reason: "Tracked file missing from tools/release-files.json",
      });
  }
  const list = sourceFiles(root);
  let links = 0,
    images = 0,
    textScanned = 0;
  const deny = [
    /https?:\/\/(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)/i,
    /\/(?:Users|home)\/[a-zA-Z0-9_-]+\/(?:Documents|Desktop|Projects)/,
    /codex:\/\/threads\//,
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    /\b(?:ghp_|github_pat_|sk-proj-)[a-zA-Z0-9_]{16,}/,
  ];
  const additional = process.env.VERIFORGE_AUDIT_PATTERNS
    ? JSON.parse(fs.readFileSync(process.env.VERIFORGE_AUDIT_PATTERNS))
    : [];
  for (const p of list) {
    const rel = relative(p, root),
      b = fs.readFileSync(p);
    if (isForbiddenPath(rel))
      failures.push({
        file: rel,
        reason: "Forbidden release path",
      });
    if (/\.(mjs|cjs)$/.test(p)) {
      const r = spawnSync(process.execPath, ["--check", p], {
        encoding: "utf8",
      });
      if (r.status !== 0)
        failures.push({ file: rel, reason: "Invalid JavaScript" });
    }
    const text = decodeUtf8Text(b, rel);
    if (text !== null) {
      textScanned++;
      for (const rule of deny)
        if (rule.test(text))
          failures.push({
            file: rel,
            reason: "Potential private information pattern",
          });
      for (const pattern of additional)
        if (new RegExp(pattern, "i").test(text))
          failures.push({ file: rel, reason: "Organization-specific content" });
      if (p.endsWith(".md"))
        for (const match of text.matchAll(
          /!?\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g,
        )) {
          const link = match[1];
          if (/^(https?:|mailto:|#)/.test(link)) continue;
          if (link.includes("${")) continue;
          const resolved = path.resolve(
            path.dirname(p),
            decodeURIComponent(link.split("#")[0]),
          );
          links++;
          if (!fs.existsSync(resolved))
            failures.push({ file: rel, reason: "Broken local link", link });
        }
      if (p.endsWith(".json"))
        try {
          JSON.parse(text);
        } catch {
          failures.push({ file: rel, reason: "Invalid JSON" });
        }
    }
  }
  const skill = path.join(root, SKILL_PREFIX),
    entry = fs.readFileSync(path.join(skill, "SKILL.md"), "utf8");
  assert.match(entry, /^---\nname: qa-workflow\n/);
  assert.match(entry, /\ndescription: .+/);
  assert.ok(entry.includes(`version: "${VERSION}"`));
  assert.ok(entry.split("\n").length < 500);
  for (const p of [
    "package.json",
    "skills/qa-workflow/package.json",
    "skills/qa-workflow/assets/capabilities.json",
  ])
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(root, p))).version,
      VERSION,
    );
  const manifest = JSON.parse(
    fs.readFileSync(path.join(skill, "assets/guides/manifest.json")),
  );
  const listedGuides = new Set();
  for (const item of manifest.items) {
    const relInSkill = item.path;
    const relFromRoot = SKILL_PREFIX + relInSkill;
    if (!skillRel.includes(relFromRoot))
      failures.push({
        file: relFromRoot,
        reason: "Guide image missing from release manifest",
      });
    listedGuides.add(relFromRoot);
    const b = fs.readFileSync(path.join(skill, relInSkill));
    assert.equal(sha(b), item.sha256);
    const m = await sharp(b).metadata();
    assert.ok(m.width > 0 && m.height > 0);
    images++;
  }
  const publicPng = skillFiles(root)
    .map((p) => relative(p, root))
    .filter((rel) => rel.endsWith(".png"));
  assert.equal(
    images,
    publicPng.length,
    "All guide images must be inventoried",
  );
  for (const png of publicPng)
    if (!listedGuides.has(png))
      failures.push({ file: png, reason: "Skill PNG missing from guide manifest" });
  const result = {
    ok: !failures.length,
    version: VERSION,
    source_files: sourceRel.length,
    skill_files: skillRel.length,
    text_files_scanned: textScanned,
    local_links_checked: links,
    guide_images_checked: images,
    failures,
    scope:
      "Reviewed release manifest source and Skill files (UTF-8 content scan); Git history and host behavior are not covered.",
  };
  if (failures.length)
    throw Object.assign(new Error("Validation failed"), { result });
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  validate()
    .then((r) => console.log(JSON.stringify(r)))
    .catch((e) => {
      console.error(JSON.stringify(e.result ?? { error: e.message }));
      process.exitCode = 1;
    });
