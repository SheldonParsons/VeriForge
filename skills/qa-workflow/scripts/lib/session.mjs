import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  Fault,
  need,
  object,
  text,
  slug,
  sha,
  encoded,
  atomicBytes,
  receipt,
  now,
  canonical,
  inside,
} from "./store.mjs";
import { privateDirectory, rejectPlainSecrets } from "./vault.mjs";

export const SESSION_ACTIONS = new Set([
  "auth.session.acquire",
  "auth.session.status",
  "auth.session.release",
  "browser.profile.create",
  "browser.profile.list",
  "browser.profile.cleanup",
]);

const SCOPE_KEYS = [
  "workspace_id",
  "project",
  "system",
  "environment",
  "service",
];

function deriveKey(salt) {
  const value = process.env.VERIFORGE_VAULT_KEY;
  need(
    typeof value === "string" && value.length >= 24,
    "VAULT_LOCKED",
    "Provide a strong VERIFORGE_VAULT_KEY through your local secret manager or environment.",
  );
  return crypto.scryptSync(value, salt, 32);
}

function checkScope(scope) {
  need(
    object(scope) &&
      SCOPE_KEYS.every(
        (k) => typeof scope[k] === "string" && scope[k].trim(),
      ) &&
      Object.keys(scope).every((k) => [...SCOPE_KEYS, "role"].includes(k)),
    "INVALID_SCOPE",
    "Session scope requires workspace_id, project, system, environment and service.",
  );
  return scope;
}

function sessionPaths(workspace, ref) {
  const root = privateDirectory(workspace);
  const dir = path.join(root, "sessions");
  const digest = sha(text(ref, "session_ref", 200));
  return {
    root,
    dir,
    file: path.join(dir, `${digest}.json`),
    lock: path.join(dir, `.lock-${digest}`),
  };
}

function withSessionLock(paths, fn) {
  fs.mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(paths.root, 0o700);
  fs.chmodSync(paths.dir, 0o700);
  try {
    fs.mkdirSync(paths.lock, { mode: 0o700 });
  } catch (e) {
    if (e?.code === "EEXIST")
      throw new Fault(
        "SESSION_LOCKED",
        "Another operation is issuing or refreshing this account session; serialize requests to avoid refresh-token conflicts.",
      );
    throw e;
  }
  try {
    return fn();
  } finally {
    fs.rmdirSync(paths.lock);
  }
}

function sessionStatusFromRecord(d) {
  const expired = d.expires_at ? Date.now() >= Date.parse(d.expires_at) : false;
  return {
    session_ref: d.session_ref,
    configured: true,
    active: d.active !== false && !expired,
    expired,
    revision: d.revision,
    scope: d.scope,
    header_name: d.header_name,
    api_prefix: d.api_prefix,
    browser_prefix: d.browser_prefix,
    owner_task: d.owner_task ?? null,
    expires_at: d.expires_at ?? null,
    updated_at: d.updated_at,
    encrypted: true,
    values_exposed: false,
  };
}

export function resolveAuthSession(
  workspace,
  sessionRef,
  scope,
  channel = "api",
) {
  const paths = sessionPaths(workspace, sessionRef);
  need(
    fs.existsSync(paths.file),
    "SESSION_MISSING",
    "Auth session is not configured.",
  );
  const d = JSON.parse(fs.readFileSync(paths.file, "utf8"));
  checkScope(scope);
  need(
    SCOPE_KEYS.every((k) => scope[k] === d.scope[k]) &&
      (!d.scope.role || d.scope.role === scope.role),
    "CREDENTIAL_SCOPE",
    "Auth session does not match the requested scope.",
  );
  need(d.active !== false, "SESSION_INACTIVE", "Auth session was released.");
  if (d.expires_at)
    need(
      Date.now() < Date.parse(d.expires_at),
      "SESSION_EXPIRED",
      "Auth session token has expired; refresh it before use.",
    );
  const { salt, iv, tag, ciphertext, ...meta } = d;
  let value;
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      deriveKey(Buffer.from(salt, "base64")),
      Buffer.from(iv, "base64"),
    );
    decipher.setAAD(encoded(meta));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    value = JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(ciphertext, "base64")),
        decipher.final(),
      ]),
    );
  } catch (e) {
    if (e instanceof Fault) throw e;
    throw new Fault(
      "VAULT_AUTH_FAILED",
      "Auth session decryption or integrity check failed.",
    );
  }
  const prefix = channel === "browser" ? d.browser_prefix : d.api_prefix;
  return {
    value,
    header_name: d.header_name,
    prefix,
    revision: d.revision,
  };
}

function profileRef(id) {
  return `.qa/browser-profiles/${slug(id)}.json`;
}

export async function sessionAction(rt, q) {
  rt.store.ready();
  const wsId = rt.store.read("workspace.json").data.id;

  if (q.action === "auth.session.status") {
    const paths = sessionPaths(rt.store.root, q.session_ref);
    if (!fs.existsSync(paths.file))
      return {
        session_ref: q.session_ref,
        configured: false,
        active: false,
        values_exposed: false,
      };
    const d = JSON.parse(fs.readFileSync(paths.file, "utf8"));
    need(
      d.scope?.workspace_id === wsId,
      "CREDENTIAL_SCOPE",
      "Auth session belongs to another workspace.",
    );
    return sessionStatusFromRecord(d);
  }

  if (q.action === "auth.session.acquire") {
    need(
      q.sso_under_test !== true,
      "SSO_TEST_NO_INJECTION",
      "SSO or login itself is under test; run real browser authentication instead of token injection.",
    );
    rt.maintainer(q);
    const scope = checkScope(q.scope);
    need(
      scope.workspace_id === wsId,
      "CREDENTIAL_SCOPE",
      "Session belongs to another workspace.",
    );
    need(
      object(q.value) &&
        typeof q.value.token === "string" &&
        q.value.token.length > 0 &&
        q.value.token.length <= 65536,
      "INVALID_SECRET",
      "Session value requires a non-empty token string.",
    );
    let expiresAt = null;
    if (q.expires_at !== undefined && q.expires_at !== null) {
      const s = text(q.expires_at, "expires_at", 64);
      need(
        !Number.isNaN(Date.parse(s)),
        "INVALID_INPUT",
        "expires_at must be a valid ISO-8601 timestamp.",
      );
      expiresAt = s;
    }
    const headerName = text(q.header_name ?? "Authorization", "header_name", 80);
    const apiPrefix =
      q.api_prefix === "" ? "" : text(q.api_prefix ?? "Bearer", "api_prefix", 40);
    const browserPrefix =
      q.browser_prefix === ""
        ? ""
        : text(q.browser_prefix ?? "bearer", "browser_prefix", 40);
    const paths = sessionPaths(rt.store.root, q.session_ref);
    return withSessionLock(paths, () => {
      const old = fs.existsSync(paths.file)
        ? JSON.parse(fs.readFileSync(paths.file, "utf8"))
        : null;
      need(
        q.expected_revision === (old?.revision ?? 0),
        "REVISION_CONFLICT",
        "Auth session changed while preparing update.",
      );
      need(
        !old || encoded(old.scope).equals(encoded(scope)),
        "CREDENTIAL_SCOPE",
        "Use a new session_ref for another credential scope.",
      );
      const salt = crypto.randomBytes(16),
        iv = crypto.randomBytes(12),
        meta = {
          schema: 1,
          session_ref: q.session_ref,
          scope,
          revision: (old?.revision ?? 0) + 1,
          active: true,
          header_name: headerName,
          api_prefix: apiPrefix,
          browser_prefix: browserPrefix,
          owner_task: q.task ?? null,
          expires_at: expiresAt,
          updated_at: now(),
        };
      const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(salt), iv);
      cipher.setAAD(encoded(meta));
      const ciphertext = Buffer.concat([
        cipher.update(encoded({ token: q.value.token })),
        cipher.final(),
      ]);
      const record = {
        ...meta,
        salt: salt.toString("base64"),
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      };
      atomicBytes(paths.file, encoded(record));
      return sessionStatusFromRecord(record);
    });
  }

  if (q.action === "auth.session.release") {
    rt.maintainer(q);
    const paths = sessionPaths(rt.store.root, q.session_ref);
    return withSessionLock(paths, () => {
      need(
        fs.existsSync(paths.file),
        "SESSION_MISSING",
        "Auth session not found.",
      );
      const old = JSON.parse(fs.readFileSync(paths.file, "utf8"));
      need(
        old.scope?.workspace_id === wsId,
        "CREDENTIAL_SCOPE",
        "Auth session belongs to another workspace.",
      );
      need(
        q.expected_revision === old.revision,
        "REVISION_CONFLICT",
        "Auth session changed.",
      );
      const salt = crypto.randomBytes(16),
        iv = crypto.randomBytes(12),
        meta = {
          schema: 1,
          session_ref: old.session_ref,
          scope: old.scope,
          revision: old.revision + 1,
          active: false,
          header_name: old.header_name,
          api_prefix: old.api_prefix,
          browser_prefix: old.browser_prefix,
          owner_task: null,
          expires_at: old.expires_at,
          updated_at: now(),
        };
      const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(salt), iv);
      cipher.setAAD(encoded(meta));
      const ciphertext = Buffer.concat([
        cipher.update(encoded({})),
        cipher.final(),
      ]);
      const record = {
        ...meta,
        salt: salt.toString("base64"),
        iv: iv.toString("base64"),
        tag: cipher.getAuthTag().toString("base64"),
        ciphertext: ciphertext.toString("base64"),
      };
      atomicBytes(paths.file, encoded(record));
      return sessionStatusFromRecord(record);
    });
  }

  if (q.action === "browser.profile.list") {
    const items = rt.store.refs(".qa/browser-profiles/*.json").map((ref) => {
      const r = rt.store.read(ref);
      const existsOnDisk =
        r.data.user_data_dir && fs.existsSync(r.data.user_data_dir);
      return {
        path: ref,
        revision: r.revision,
        ...r.data,
        exists_on_disk: Boolean(existsOnDisk),
      };
    });
    return {
      items: items.filter(
        (x) =>
          (!q.active_only || x.status === "active") &&
          (!q.project || x.project === slug(q.project)),
      ),
      active_count: items.filter((x) => x.status === "active").length,
    };
  }

  if (q.action === "browser.profile.create") {
    return rt.store.locked(() => {
      rt.store.ready(true);
      rt.store.requireV3();
      const task = rt.task(q);
      const id = slug(q.profile);
      const ref = profileRef(id);
      need(
        !rt.store.read(ref, true),
        "ALREADY_EXISTS",
        "Browser profile ID already exists; choose a unique task profile ID.",
      );
      const tmpBase = canonical(os.tmpdir());
      const dirName = `veriforge-chrome-${sha(wsId).slice(0, 8)}-${id}-${crypto.randomBytes(4).toString("hex")}`;
      const userDataDir = path.join(tmpBase, dirName);
      fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
      const data = {
        kind: "browser_profile",
        profile: id,
        project: q.project,
        requirement: q.requirement,
        task: q.task,
        owner: q.actor,
        status: "active",
        headless: true,
        isolated: true,
        user_data_dir: userDataDir,
        args_hint: ["--headless", "--isolated", `--user-data-dir=${userDataDir}`],
        created_at: now(),
        cleaned_at: null,
        basis: text(q.basis ?? `Dedicated headless profile for ${task.r.data.task}`, "basis", 500),
      };
      rejectPlainSecrets(data);
      return receipt(ref, rt.store.write(ref, data, 0), {
        user_data_dir: userDataDir,
        args_hint: data.args_hint,
        external_action_executed: false,
      });
    });
  }

  if (q.action === "browser.profile.cleanup") {
    return rt.store.locked(() => {
      rt.store.ready();
      const id = slug(q.profile),
        ref = profileRef(id),
        r = rt.store.read(ref);
      need(
        r.data.owner === q.actor || q.owner_stopped === true,
        "NOT_OWNER",
        "Only the profile owner (or confirmed owner_stopped:true) may clean up this profile.",
      );
      const tmpBase = canonical(os.tmpdir());
      const target = canonical(r.data.user_data_dir);
      need(
        inside(tmpBase, target) &&
          path.basename(target).startsWith("veriforge-chrome-"),
        "UNSAFE_PATH",
        "Refusing to remove a directory outside VeriForge temp browser profiles.",
      );
      let removed = false;
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
        removed = true;
      }
      r.data = {
        ...r.data,
        status: "cleaned",
        cleaned_at: now(),
        cleanup_note: text(q.note ?? "Task profile cleaned", "note", 500),
      };
      return receipt(ref, rt.store.write(ref, r.data, q.expected_revision), {
        removed_from_disk: removed,
        external_action_executed: false,
      });
    });
  }
}
