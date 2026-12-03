import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ROOT,
  SKILL_PREFIX,
  readReleaseManifest,
  isForbiddenPath,
} from "./files.mjs";
import { validate } from "./validate.mjs";
import {
  zipFiles,
  unzipChecked,
} from "../skills/qa-workflow/scripts/lib/archive.mjs";
import {
  VERSION,
  sha,
  atomicBytes,
  encoded,
} from "../skills/qa-workflow/scripts/lib/store.mjs";

function verifyArchiveMembers(name, bytes, expectedEntries) {
  const check = unzipChecked(bytes);
  const actualKeys = Object.keys(check).sort();
  const expectedKeys = expectedEntries.map(([k]) => k).sort();
  if (actualKeys.length !== expectedKeys.length)
    throw new Error(
      `Entry count mismatch in ${name}: expected ${expectedKeys.length}, got ${actualKeys.length}`,
    );
  const expectedMap = new Map(expectedEntries);
  for (let i = 0; i < expectedKeys.length; i++) {
    const key = actualKeys[i];
    if (key !== expectedKeys[i])
      throw new Error(
        `Entry path mismatch in ${name}: expected ${expectedKeys[i]}, got ${key}`,
      );
    const stripped = key.slice(key.indexOf("/") + 1);
    if (isForbiddenPath(stripped))
      throw new Error(`Forbidden entry packaged in ${name}: ${key}`);
    if (sha(check[key]) !== sha(expectedMap.get(key)))
      throw new Error(`Entry content mismatch in ${name}: ${key}`);
  }
}

export async function buildPackages({
  root = ROOT,
  outDir = path.join(ROOT, "dist"),
  checkGit = true,
} = {}) {
  await validate({ root, checkGit });
  fs.mkdirSync(outDir, { recursive: true });
  const { skillRel, sourceRel } = readReleaseManifest(root);
  const sets = [
    {
      name: `veriforge-${VERSION}.zip`,
      files: skillRel.map((rel) => [
        "qa-workflow/" + rel.slice(SKILL_PREFIX.length),
        fs.readFileSync(path.join(root, rel)),
      ]),
    },
    {
      name: `veriforge-source-${VERSION}.zip`,
      files: sourceRel.map((rel) => [
        "VeriForge/" + rel,
        fs.readFileSync(path.join(root, rel)),
      ]),
    },
  ];
  const outputs = [];
  for (const set of sets) {
    const bytes = zipFiles(Object.fromEntries(set.files));
    verifyArchiveMembers(set.name, bytes, set.files);
    const target = path.join(outDir, set.name);
    if (fs.existsSync(target)) {
      if (sha(fs.readFileSync(target)) !== sha(bytes))
        throw new Error(
          "Output exists with different content; use a fresh build output after preserving the prior candidate.",
        );
    } else atomicBytes(target, bytes, false);
    outputs.push({
      file: set.name,
      sha256: sha(bytes),
      bytes: bytes.length,
      files: set.files.length,
    });
  }
  const manifest = {
    version: VERSION,
    outputs,
    contains_git_history: false,
    contains_dependencies: false,
  };
  atomicBytes(
    path.join(outDir, `veriforge-${VERSION}.manifest.json`),
    encoded(manifest),
  );
  return manifest;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  buildPackages()
    .then((m) => console.log(JSON.stringify(m)))
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
    });
