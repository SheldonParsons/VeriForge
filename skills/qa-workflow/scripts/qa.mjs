#!/usr/bin/env node
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { VERSION, Fault, need, object } from "./lib/errors.mjs";

const MAX_REQUEST_BYTES = 1024 * 1024;
const MODE_FLAGS = new Set(["--capabilities", "--version", "--help"]);
const KNOWN_FLAGS = new Set(["--workspace", "--request", ...MODE_FLAGS]);

export function parseArgs(args) {
  let workspace, requestFile, mode;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--workspace") {
      need(
        workspace === undefined,
        "INVALID_INPUT",
        "Duplicate --workspace argument.",
      );
      const next = args[i + 1];
      need(
        next !== undefined && next !== "" && !KNOWN_FLAGS.has(next),
        "INVALID_INPUT",
        "Missing value for --workspace.",
      );
      workspace = next;
      i++;
    } else if (arg === "--request") {
      need(
        requestFile === undefined,
        "INVALID_INPUT",
        "Duplicate --request argument.",
      );
      const next = args[i + 1];
      need(
        next !== undefined && next !== "" && !KNOWN_FLAGS.has(next),
        "INVALID_INPUT",
        "Missing value for --request.",
      );
      requestFile = next;
      i++;
    } else if (MODE_FLAGS.has(arg)) {
      need(
        mode === undefined,
        "INVALID_INPUT",
        "Conflicting mode flags. Use only one of --help, --version, or --capabilities.",
      );
      mode = arg;
    } else {
      throw new Fault(
        "INVALID_INPUT",
        "Unknown argument. Run with --help to see supported options.",
      );
    }
  }
  if (mode && (workspace !== undefined || requestFile !== undefined))
    throw new Fault(
      "INVALID_INPUT",
      `${mode} cannot be combined with --workspace or --request.`,
    );
  return { workspace, requestFile, mode };
}

export async function execute(workspace, q) {
  need(object(q), "INVALID_INPUT", "A JSON object is required.");
  need(
    typeof q.action === "string" && q.action.trim(),
    "INVALID_INPUT",
    "A nonempty string action is required.",
  );
  if (q.action === "capabilities")
    return {
      ...JSON.parse(
        fs.readFileSync(
          new URL("../assets/capabilities.json", import.meta.url),
          "utf8",
        ),
      ),
      version: VERSION,
    };
  let dispatch;
  try {
    ({ dispatch } = await import("./lib/dispatch.mjs"));
  } catch (e) {
    if (e?.code === "ERR_MODULE_NOT_FOUND")
      throw new Fault(
        "DEPENDENCIES_MISSING",
        "Local dependencies are not installed. Run `npm ci --omit=dev` in the Skill directory before running workflow actions.",
      );
    throw e;
  }
  return dispatch(workspace, q);
}

async function readRequestBytes(requestFile) {
  if (requestFile !== undefined) {
    let stat;
    try {
      stat = fs.statSync(requestFile);
    } catch (e) {
      if (e?.code === "ENOENT")
        throw new Fault("REQUEST_FILE_NOT_FOUND", "Request file not found.");
      throw e;
    }
    need(
      stat.isFile(),
      "INVALID_INPUT",
      "Request path must be a regular file.",
    );
    need(
      stat.size <= MAX_REQUEST_BYTES,
      "INVALID_INPUT",
      "Request exceeds 1 MiB.",
    );
    return fs.readFileSync(requestFile);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    process.stdin.on("data", (b) => {
      n += b.length;
      if (n > MAX_REQUEST_BYTES) {
        reject(new Fault("INVALID_INPUT", "Request exceeds 1 MiB."));
        process.stdin.destroy();
      } else chunks.push(b);
    });
    process.stdin.on("error", reject);
    process.stdin.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

async function main() {
  const { workspace, requestFile, mode } = parseArgs(process.argv.slice(2));
  if (mode === "--version") {
    console.log(VERSION);
    return;
  }
  if (mode === "--help") {
    console.log(
      "Usage: node scripts/qa.mjs --workspace PATH [--request FILE]\n" +
        "Pass one JSON request on stdin or via --request FILE (max 1 MiB).\n" +
        "Standalone modes (no workspace or dependencies required): --help, --version, --capabilities.",
    );
    return;
  }
  let q;
  if (mode === "--capabilities") q = { action: "capabilities" };
  else {
    const input = await readRequestBytes(requestFile);
    need(
      input.length <= MAX_REQUEST_BYTES,
      "INVALID_INPUT",
      "Request exceeds 1 MiB.",
    );
    try {
      q = JSON.parse(input);
    } catch {
      throw new Fault("INVALID_JSON", "Input is not valid JSON.");
    }
  }
  const result = await execute(workspace, q);
  console.log(JSON.stringify({ ok: true, action: q.action, result }));
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])
)
  main().catch((e) => {
    console.log(
      JSON.stringify({
        ok: false,
        error: {
          code: e instanceof Fault ? e.code : "IO_ERROR",
          message:
            e instanceof Fault
              ? e.message
              : "Local operation failed. Inspect saved state before retry.",
          details: e instanceof Fault ? e.details : {},
        },
      }),
    );
    process.exitCode = e instanceof Fault ? 2 : 3;
  });
