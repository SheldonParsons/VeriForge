import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
export const SKILL_PREFIX = "skills/qa-workflow/";
export const MANIFEST_REL = "tools/release-files.json";

const FORBIDDEN_SEGMENTS = new Set([
  ".git",
  ".local",
  "node_modules",
  "dist",
  "coverage",
  "__pycache__",
  "public_launch_kit",
  ".DS_Store",
]);

export const relative = (p, root = ROOT) =>
  path.relative(root, p).split(path.sep).join("/");

export function isForbiddenPath(rel) {
  if (
    typeof rel !== "string" ||
    !rel ||
    rel.startsWith("/") ||
    rel.endsWith("/") ||
    rel.includes("\\") ||
    rel.includes("\0")
  )
    return true;
  const parts = rel.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") return true;
    if (FORBIDDEN_SEGMENTS.has(part)) return true;
    if (/^\.env($|\.)/i.test(part) && part !== ".env.example") return true;
    if (part.endsWith("~") || part.endsWith(".swp") || part.endsWith(".swo"))
      return true;
  }
  if (/\.(py|pyc|pyo|zip)$/i.test(rel)) return true;
  return false;
}

function validateManifestList(list, label, root, requireSkillPrefix) {
  if (!Array.isArray(list) || !list.length)
    throw new Error(`Release manifest ${label} must be a non-empty array.`);
  const seen = new Set();
  const resolved = [];
  for (const rel of list) {
    if (isForbiddenPath(rel))
      throw new Error(`Forbidden path in release manifest ${label}: ${rel}`);
    if (requireSkillPrefix && !rel.startsWith(SKILL_PREFIX))
      throw new Error(
        `Entry in ${label} must stay under ${SKILL_PREFIX}: ${rel}`,
      );
    if (!requireSkillPrefix && rel.startsWith(SKILL_PREFIX))
      throw new Error(
        `Entry in ${label} must not live under ${SKILL_PREFIX}: ${rel}`,
      );
    if (seen.has(rel))
      throw new Error(`Duplicate entry in release manifest ${label}: ${rel}`);
    seen.add(rel);
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(path.resolve(root) + path.sep))
      throw new Error(`Manifest path escapes root: ${rel}`);
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      throw new Error(`Missing release manifest file: ${rel}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new Error(
        `Release manifest entry must be a regular non-symlink file: ${rel}`,
      );
    resolved.push(rel);
  }
  return resolved.sort();
}

export function readReleaseManifest(root = ROOT) {
  const manifestPath = path.join(root, MANIFEST_REL);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (e) {
    throw new Error(
      `Cannot read release manifest (${MANIFEST_REL}): ${e.message}`,
    );
  }
  if (!manifest || typeof manifest !== "object" || manifest.schema !== 1)
    throw new Error("Unsupported release manifest schema.");
  const skillRel = validateManifestList(
    manifest.skill_files,
    "skill_files",
    root,
    true,
  );
  const repoRel = validateManifestList(
    manifest.repo_files,
    "repo_files",
    root,
    false,
  );
  if (!repoRel.includes(MANIFEST_REL))
    throw new Error(`Release manifest must include ${MANIFEST_REL}.`);
  const sourceRel = [...repoRel, ...skillRel].sort();
  return { manifest, skillRel, repoRel, sourceRel };
}

export function skillFiles(root = ROOT) {
  return readReleaseManifest(root).skillRel.map((rel) => path.join(root, rel));
}

export function sourceFiles(root = ROOT) {
  return readReleaseManifest(root).sourceRel.map((rel) => path.join(root, rel));
}

export function unlistedTrackedFiles(root = ROOT) {
  if (!fs.existsSync(path.join(root, ".git"))) return [];
  const r = spawnSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
  });
  if (r.status !== 0) return [];
  const { sourceRel } = readReleaseManifest(root);
  const listed = new Set(sourceRel);
  const tracked = r.stdout.split("\0").filter(Boolean);
  return tracked.filter((rel) => !listed.has(rel)).sort();
}
