import fs from "node:fs";
import path from "node:path";
import { ROOT, SKILL_PREFIX, skillFiles } from "./files.mjs";

const canonical = (value) => {
  let p = path.resolve(value);
  const tail = [];
  while (!fs.existsSync(p)) {
    tail.unshift(path.basename(p));
    p = path.dirname(p);
  }
  return path.join(fs.realpathSync(p), ...tail);
};

const inside = (root, p) => p === root || p.startsWith(root + path.sep);

function fail(message, code = 2) {
  console.error(message);
  process.exitCode = code;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--target" || !args[1]) {
    return fail(
      "Usage: node tools/install.mjs --target /new/path/qa-workflow",
    );
  }
  const source = path.join(ROOT, SKILL_PREFIX);
  let target;
  try {
    target = canonical(args[1]);
  } catch (e) {
    return fail(`Cannot resolve target path: ${e.message}`);
  }
  if (path.basename(target) !== "qa-workflow")
    return fail(
      'Target path must end with "qa-workflow" (for example: /new/path/qa-workflow).',
    );
  if (fs.existsSync(target))
    return fail(
      "Target directory already exists. Choose a new path or archive/remove the existing installation first.",
    );
  if (inside(source, target))
    return fail("Target directory must be outside the source Skill directory.");

  const reviewed = skillFiles(ROOT);
  fs.mkdirSync(target, { recursive: true });
  try {
    for (const p of reviewed) {
      const dest = path.join(target, path.relative(source, p));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(p, dest, fs.constants.COPYFILE_EXCL);
    }
  } catch (e) {
    fs.writeFileSync(
      path.join(target, ".install-incomplete"),
      "Installation incomplete; preserve or remove this new directory before retry.",
    );
    return fail(`Installation failed: ${e.message}`, 1);
  }
  console.log(
    JSON.stringify({
      installed: target,
      files: reviewed.length,
      host_discovery_verified: false,
      dependencies_installed: false,
      next: "Run npm ci --omit=dev in the target, then node scripts/qa.mjs --capabilities. Refresh the host according to its actual Skill discovery mechanism.",
    }),
  );
}

main();
