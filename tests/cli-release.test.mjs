import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ROOT, relative, sourceFiles, skillFiles } from "../tools/files.mjs";
import { validate } from "../tools/validate.mjs";
import { buildPackages } from "../tools/package.mjs";
import { unzipChecked } from "../skills/qa-workflow/scripts/lib/archive.mjs";
import { VERSION } from "../skills/qa-workflow/scripts/lib/errors.mjs";

const QA_SCRIPT = path.join(ROOT, "skills/qa-workflow/scripts/qa.mjs");
const INSTALL_SCRIPT = path.join(ROOT, "tools/install.mjs");

function runCli(args, { input, script = QA_SCRIPT, cwd = ROOT } = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    input,
    cwd,
    encoding: "utf8",
    timeout: 15000,
  });
}

test("CLI rejects malformed flags, missing values, conflicting modes, bad request paths and non-string actions", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veriforge-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cases = [
    { args: ["--unknown"], code: "INVALID_INPUT" },
    { args: ["--workspace"], code: "INVALID_INPUT" },
    { args: ["--request"], code: "INVALID_INPUT" },
    { args: ["--request", "--workspace", dir], code: "INVALID_INPUT" },
    { args: ["--help", "--version"], code: "INVALID_INPUT" },
    { args: ["--version", "--capabilities"], code: "INVALID_INPUT" },
    { args: ["--capabilities", "--workspace", dir], code: "INVALID_INPUT" },
    {
      args: ["--workspace", dir, "--request", path.join(dir, "missing.json")],
      code: "REQUEST_FILE_NOT_FOUND",
    },
  ];
  for (const c of cases) {
    const r = runCli(c.args, { input: "{}" });
    assert.equal(r.status, 2, `args=${c.args.join(" ")} stdout=${r.stdout}`);
    const body = JSON.parse(r.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, c.code);
  }

  // Oversized request file rejected before reading into JSON parser
  const big = path.join(dir, "big.json");
  fs.writeFileSync(big, Buffer.alloc(1024 * 1024 + 8, 0x20));
  const over = runCli(["--workspace", dir, "--request", big]);
  assert.equal(over.status, 2);
  assert.equal(JSON.parse(over.stdout).error.code, "INVALID_INPUT");

  // Non-string action returns INVALID_INPUT (exit 2), not IO_ERROR (exit 3)
  const badAction = runCli(["--workspace", dir], {
    input: JSON.stringify({ action: 123 }),
  });
  assert.equal(badAction.status, 2);
  assert.equal(JSON.parse(badAction.stdout).error.code, "INVALID_INPUT");

  // Valid stdin and valid --request file work cleanly
  const stdinOk = runCli([], {
    input: JSON.stringify({ action: "capabilities" }),
  });
  assert.equal(stdinOk.status, 0, stdinOk.stdout + stdinOk.stderr);
  assert.equal(JSON.parse(stdinOk.stdout).result.version, VERSION);

  const reqFile = path.join(dir, "caps.json");
  fs.writeFileSync(reqFile, JSON.stringify({ action: "capabilities" }));
  const fileOk = runCli(["--request", reqFile]);
  assert.equal(fileOk.status, 0, fileOk.stdout + fileOk.stderr);
  assert.equal(JSON.parse(fileOk.stdout).result.version, VERSION);
});

test("CLI info modes work without node_modules and workflow actions return actionable guidance", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veriforge-nodeps-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const isolatedSkill = path.join(dir, "qa-workflow");
  const skillSrc = path.join(ROOT, "skills/qa-workflow");
  for (const p of skillFiles(ROOT)) {
    const dest = path.join(isolatedSkill, path.relative(skillSrc, p));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(p, dest);
  }
  const isolatedQa = path.join(isolatedSkill, "scripts/qa.mjs");

  const ver = runCli(["--version"], { script: isolatedQa, cwd: isolatedSkill });
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.stdout.trim(), VERSION);

  const help = runCli(["--help"], { script: isolatedQa, cwd: isolatedSkill });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--capabilities/);

  const caps = runCli(["--capabilities"], {
    script: isolatedQa,
    cwd: isolatedSkill,
  });
  assert.equal(caps.status, 0, caps.stderr);
  assert.equal(JSON.parse(caps.stdout).ok, true);

  const init = runCli(["--workspace", path.join(dir, "ws")], {
    script: isolatedQa,
    cwd: isolatedSkill,
    input: JSON.stringify({
      action: "workspace.init",
      title: "No deps test",
      actor: "lead",
    }),
  });
  assert.equal(init.status, 2, init.stdout + init.stderr);
  const parsed = JSON.parse(init.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, "DEPENDENCIES_MISSING");
  assert.match(parsed.error.message, /npm ci --omit=dev/);
});

test("installer prints concise errors without stack traces and skips untracked files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veriforge-inst-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const badArgs = spawnSync(process.execPath, [INSTALL_SCRIPT], {
    encoding: "utf8",
  });
  assert.notEqual(badArgs.status, 0);
  assert.match(badArgs.stderr, /Usage:/);
  assert.equal(badArgs.stderr.includes("at "), false);

  const badName = spawnSync(
    process.execPath,
    [INSTALL_SCRIPT, "--target", path.join(dir, "other-name")],
    { encoding: "utf8" },
  );
  assert.notEqual(badName.status, 0);
  assert.match(badName.stderr, /qa-workflow/);
  assert.equal(badName.stderr.includes("at "), false);

  const target = path.join(dir, "qa-workflow");
  const first = spawnSync(
    process.execPath,
    [INSTALL_SCRIPT, "--target", target],
    { encoding: "utf8" },
  );
  assert.equal(first.status, 0, first.stderr);

  const second = spawnSync(
    process.execPath,
    [INSTALL_SCRIPT, "--target", target],
    { encoding: "utf8" },
  );
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /already exists/i);
  assert.equal(second.stderr.includes("at "), false);
});

test("release packaging strictly follows manifest, excludes untracked drafts/.env, and validates all UTF-8 text files", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veriforge-rel-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repoCopy = path.join(dir, "repo");
  const outDir = path.join(dir, "dist");
  for (const p of sourceFiles(ROOT)) {
    const dest = path.join(repoCopy, relative(p, ROOT));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(p, dest);
  }
  // Drop untracked sentinels (harmless contents)
  fs.writeFileSync(path.join(repoCopy, ".env"), "SENTINEL=1\n");
  fs.writeFileSync(
    path.join(repoCopy, "skills/qa-workflow/.env"),
    "SENTINEL=1\n",
  );
  fs.writeFileSync(path.join(repoCopy, "skills/qa-workflow/.DS_Store"), "junk");
  fs.mkdirSync(path.join(repoCopy, "docs/public_launch_kit"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(repoCopy, "docs/public_launch_kit/draft.md"),
    "# Draft\n",
  );

  const manifest = await buildPackages({
    root: repoCopy,
    outDir,
    checkGit: false,
  });
  assert.equal(manifest.outputs.length, 2);
  for (const out of manifest.outputs) {
    const entries = Object.keys(
      unzipChecked(fs.readFileSync(path.join(outDir, out.file))),
    );
    assert.equal(
      entries.some((e) => e.includes(".env") || e.includes(".DS_Store") || e.includes("public_launch_kit")),
      false,
      `unexpected sentinel packaged in ${out.file}`,
    );
  }

  // Verify UTF-8 text scanning covers .txt and extensionless files
  const syntheticToken = ["ghp_", "0".repeat(20)].join("");
  const promptTxt = path.join(repoCopy, "docs/assets/workflow-overview.prompt.txt");
  const origPrompt = fs.readFileSync(promptTxt, "utf8");
  fs.writeFileSync(promptTxt, origPrompt + "\n" + syntheticToken + "\n");
  await assert.rejects(
    validate({ root: repoCopy, checkGit: false }),
    (e) =>
      e.result?.failures?.some(
        (f) => f.file === "docs/assets/workflow-overview.prompt.txt",
      ),
  );
  fs.writeFileSync(promptTxt, origPrompt);

  const licenseFile = path.join(
    repoCopy,
    "skills/qa-workflow/third-party/screenshot-annotator-LICENSE",
  );
  const origLic = fs.readFileSync(licenseFile, "utf8");
  fs.writeFileSync(
    licenseFile,
    origLic + "\n" + "/Users/" + "alice/Documents/private\n",
  );
  await assert.rejects(
    validate({ root: repoCopy, checkGit: false }),
    (e) =>
      e.result?.failures?.some(
        (f) =>
          f.file ===
          "skills/qa-workflow/third-party/screenshot-annotator-LICENSE",
      ),
  );
});

test("zipFiles produces identical SHA-256 hashes across different timezones", () => {
  const archiveUrl = new URL(
    "../skills/qa-workflow/scripts/lib/archive.mjs",
    import.meta.url,
  ).href;
  const code = `
    import crypto from "node:crypto";
    import { zipFiles } from ${JSON.stringify(archiveUrl)};
    const z = zipFiles({ "b.txt": Buffer.from("beta"), "a.txt": Buffer.from("alpha") });
    console.log(crypto.createHash("sha256").update(z).digest("hex"));
  `;
  const hashes = ["UTC", "Asia/Shanghai", "America/Los_Angeles"].map((TZ) => {
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, TZ },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  });
  assert.equal(hashes[0], hashes[1]);
  assert.equal(hashes[0], hashes[2]);
});
