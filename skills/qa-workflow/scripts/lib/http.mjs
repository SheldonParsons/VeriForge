import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import {
  need,
  object,
  text,
  sha,
  encoded,
  now,
  canonical,
  inside,
  Fault,
} from "./store.mjs";
import {
  Vault,
  privateDirectory,
  redact,
  rejectPlainSecrets,
} from "./vault.mjs";
import { resolveAuthSession } from "./session.mjs";
import {
  actionCommand,
  actionRef,
  requireAction,
  saveEvidence,
} from "./actions.mjs";

export function at(value, p) {
  if (!p) return value;
  let x = value;
  for (const k of p.split(".")) {
    need(
      !["__proto__", "prototype", "constructor"].includes(k),
      "INVALID_PATH",
      "Unsafe assertion path.",
    );
    x = x?.[k];
  }
  return x;
}
export function assertions(actual, checks = []) {
  need(
    Array.isArray(checks) && checks.length <= 100,
    "INVALID_INPUT",
    "Invalid checks.",
  );
  return checks.map((c) => {
    need(
      object(c) && typeof c.path === "string",
      "INVALID_INPUT",
      "Assertion path required.",
    );
    const value = at(actual, c.path);
    let pass;
    if (Object.hasOwn(c, "equals"))
      pass = encoded(value ?? null).equals(encoded(c.equals));
    else if (Object.hasOwn(c, "exists"))
      pass = (value !== undefined && value !== null) === c.exists;
    else if (Object.hasOwn(c, "includes"))
      pass = typeof value === "string" && value.includes(c.includes);
    else
      throw new Fault("INVALID_ASSERTION", "Use equals, exists or includes.");
    return { path: c.path, passed: pass };
  });
}
export function requestURL(raw, origins) {
  const u = new URL(raw);
  need(
    ["http:", "https:"].includes(u.protocol) && !u.username && !u.password,
    "INVALID_URL",
    "HTTP/HTTPS URL without userinfo required.",
  );
  need(
    Array.isArray(origins) && origins.includes(u.origin),
    "ORIGIN_NOT_ALLOWED",
    "Target origin is outside the configured project scope.",
  );
  for (const key of u.searchParams.keys())
    need(
      !/token|password|secret|api.?key/i.test(key),
      "SECRET_IN_URL",
      "Use a credential binding instead of URL secrets.",
    );
  return u;
}
export function isLoopbackHost(hostname) {
  const h = String(hostname ?? "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]";
}
export function requireSecureCredentialTransport(url, hasCredential) {
  if (!hasCredential) return;
  need(
    url.protocol === "https:" || isLoopbackHost(url.hostname),
    "INSECURE_TRANSPORT",
    "Credentialed HTTP requests require HTTPS for non-loopback targets.",
  );
}
export function validateRequest(request, origins) {
  const url = requestURL(request.url, origins);
  requireSecureCredentialTransport(
    url,
    Boolean(request.credential_ref || request.session_ref),
  );
  const method = (request.method ?? "GET").toUpperCase();
  need(
    ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(
      method,
    ),
    "INVALID_INPUT",
    "Unsupported HTTP method.",
  );
  const payloadKinds = [
    request.body !== undefined,
    request.form !== undefined,
    request.multipart !== undefined,
  ].filter(Boolean).length;
  need(
    payloadKinds <= 1,
    "INVALID_INPUT",
    "Specify at most one of body, form, or multipart.",
  );
  need(
    !(["GET", "HEAD"].includes(method) && payloadKinds > 0),
    "INVALID_INPUT",
    "This method cannot carry a body.",
  );
  if (request.form !== undefined) {
    need(
      object(request.form) &&
        Object.values(request.form).every(
          (v) =>
            typeof v === "string" ||
            typeof v === "number" ||
            typeof v === "boolean",
        ),
      "INVALID_INPUT",
      "form must be a flat scalar key-value object.",
    );
  }
  if (request.multipart !== undefined) {
    need(
      object(request.multipart),
      "INVALID_INPUT",
      "multipart must be an object with fields and/or files.",
    );
    if (request.multipart.fields !== undefined)
      need(
        object(request.multipart.fields),
        "INVALID_INPUT",
        "multipart.fields must be an object.",
      );
    if (request.multipart.files !== undefined) {
      need(
        Array.isArray(request.multipart.files) &&
          request.multipart.files.length <= 20,
        "INVALID_INPUT",
        "multipart.files must be an array (max 20).",
      );
      for (const f of request.multipart.files) {
        need(
          object(f) &&
            typeof f.field === "string" &&
            f.field.trim() &&
            typeof f.path === "string" &&
            f.path.trim(),
          "INVALID_INPUT",
          "Each multipart file needs field and path.",
        );
      }
    }
  }
  const timeout = request.timeout_ms ?? 15000,
    max = request.max_response_bytes ?? 2097152;
  need(
    Number.isInteger(timeout) && timeout >= 100 && timeout <= 60000,
    "INVALID_INPUT",
    "Invalid timeout.",
  );
  need(
    Number.isInteger(max) && max > 0 && max <= 16777216,
    "INVALID_INPUT",
    "Invalid response bound.",
  );
  assertions({}, request.expect ?? []);
  rejectPlainSecrets(request);
  return method;
}
export async function fetchObserved(
  request,
  { origins, credential, session, known = [], workspace = null } = {},
) {
  validateRequest(request, origins);
  const url = requestURL(request.url, origins),
    method = (request.method ?? "GET").toUpperCase();
  requireSecureCredentialTransport(
    url,
    Boolean(
      credential || session || request.credential_ref || request.session_ref,
    ),
  );
  need(
    ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(
      method,
    ),
    "INVALID_INPUT",
    "Unsupported HTTP method.",
  );
  rejectPlainSecrets(request.headers ?? {});
  const headers = { ...(request.headers ?? {}) };
  if (request.no_store === true) {
    headers["Cache-Control"] = "no-store, no-cache";
    headers.Pragma = "no-cache";
    url.searchParams.set("_vf_nocache", String(Date.now()));
  }
  if (session) {
    need(session.value?.token, "CREDENTIAL_FIELDS", "Session token missing.");
    const headerName = request.auth?.header ?? session.header_name ?? "Authorization";
    const prefix =
      request.auth?.prefix !== undefined ? request.auth.prefix : session.prefix;
    headers[headerName] = prefix
      ? `${prefix} ${session.value.token}`
      : session.value.token;
  } else if (credential) {
    const strategy = request.auth?.strategy ?? "bearer",
      v = credential.value;
    if (strategy === "basic") {
      need(
        v.username && v.password,
        "CREDENTIAL_FIELDS",
        "Basic credentials are incomplete.",
      );
      headers.Authorization =
        "Basic " +
        Buffer.from(`${v.username}:${v.password}`).toString("base64");
    } else {
      need(v.token, "CREDENTIAL_FIELDS", "Token is missing.");
      if (strategy === "token") {
        headers[request.auth?.header ?? "Token"] = v.token;
      } else if (strategy === "bearer") {
        const prefix =
          request.auth?.prefix !== undefined ? request.auth.prefix : "Bearer";
        headers[request.auth?.header ?? "Authorization"] = prefix
          ? `${prefix} ${v.token}`
          : v.token;
      } else if (strategy === "header") {
        const headerName = text(request.auth?.header, "auth.header", 80);
        const prefix = request.auth?.prefix ?? "";
        headers[headerName] = prefix ? `${prefix} ${v.token}` : v.token;
      } else
        throw new Fault("INVALID_AUTH", "Unsupported authentication strategy.");
    }
  }
  let body;
  if (request.multipart !== undefined) {
    const form = new FormData();
    const priv = privateDirectory(workspace);
    for (const [k, v] of Object.entries(request.multipart.fields ?? {}))
      form.append(k, String(v));
    for (const f of request.multipart.files ?? []) {
      const resolved = canonical(f.path);
      need(
        !inside(priv, resolved),
        "PRIVATE_SOURCE",
        "Cannot upload files from private credential storage.",
      );
      need(
        fs.existsSync(resolved) && fs.statSync(resolved).isFile(),
        "INVALID_INPUT",
        "Multipart upload file must exist as a regular file.",
      );
      const stat = fs.statSync(resolved);
      need(
        stat.size <= 50 * 1024 * 1024,
        "INVALID_INPUT",
        "Multipart upload file exceeds 50 MiB limit.",
      );
      const fileBytes = fs.readFileSync(resolved);
      const blob = new Blob([fileBytes], {
        type: f.content_type ?? "application/octet-stream",
      });
      form.append(f.field, blob, f.filename ?? path.basename(resolved));
    }
    body = form;
  } else if (request.form !== undefined) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(request.form))
      params.append(k, String(v));
    body = params.toString();
    headers["Content-Type"] ??= "application/x-www-form-urlencoded";
  } else if (request.body !== undefined) {
    body =
      typeof request.body === "string"
        ? request.body
        : JSON.stringify(request.body);
    headers["Content-Type"] ??=
      typeof request.body === "string" ? "text/plain" : "application/json";
  }
  need(
    !(["GET", "HEAD"].includes(method) && body !== undefined),
    "INVALID_INPUT",
    "This method cannot carry a body.",
  );
  const timeout = request.timeout_ms ?? 15000;
  need(
    Number.isInteger(timeout) && timeout >= 100 && timeout <= 60000,
    "INVALID_INPUT",
    "Timeout must be 100–60000 ms.",
  );
  const started = Date.now();
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeout),
      redirect: "manual",
    });
  } catch {
    throw new Fault(
      "TRANSPORT_UNKNOWN",
      "Request outcome is unknown; reconcile before replay.",
    );
  }
  const max = request.max_response_bytes ?? 2 * 1024 * 1024;
  need(
    Number.isInteger(max) && max > 0 && max <= 16 * 1024 * 1024,
    "INVALID_INPUT",
    "Invalid response bound.",
  );
  const chunks = [];
  let size = 0,
    truncated = false;
  if (response.body) {
    const reader = response.body.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (size + value.length > max) {
        chunks.push(value.slice(0, Math.max(0, max - size)));
        size = max;
        truncated = true;
        await reader.cancel();
        break;
      }
      chunks.push(value);
      size += value.length;
    }
  }
  const bytes = Buffer.concat(chunks.map((x) => Buffer.from(x)));
  const digest = sha(bytes);
  const resHeaders = Object.fromEntries(response.headers);
  const contentType = String(resHeaders["content-type"] ?? "").toLowerCase();
  let imageVerified = null,
    imageMeta = null;
  if (request.expect_image) {
    const cfg = object(request.expect_image) ? request.expect_image : {};
    const allowedFormats = cfg.formats ?? ["png", "jpeg", "webp", "gif"];
    const looksHtmlOrText =
      contentType.startsWith("text/html") ||
      contentType.startsWith("text/plain");
    if (response.status === 200 && !truncated && !looksHtmlOrText) {
      try {
        const meta = await sharp(bytes, { limitInputPixels: 40000000 }).metadata();
        const okFormat = allowedFormats.includes(meta.format);
        const okWidth =
          (meta.width ?? 0) > 0 && (meta.width ?? 0) >= (cfg.min_width ?? 1);
        const okHeight =
          (meta.height ?? 0) > 0 && (meta.height ?? 0) >= (cfg.min_height ?? 1);
        const okSha = !cfg.sha256 || cfg.sha256 === digest;
        imageVerified = okFormat && okWidth && okHeight && okSha;
        imageMeta = {
          format: meta.format ?? null,
          width: meta.width ?? 0,
          height: meta.height ?? 0,
          content_type: contentType || null,
          sha256: digest,
        };
      } catch {
        imageVerified = false;
        imageMeta = {
          format: null,
          width: 0,
          height: 0,
          content_type: contentType || null,
          sha256: digest,
          decode_error: true,
        };
      }
    } else {
      imageVerified = false;
      imageMeta = {
        format: null,
        width: 0,
        height: 0,
        content_type: contentType || null,
        sha256: digest,
        rejected_content_type: looksHtmlOrText,
      };
    }
  }
  let parsed;
  if (request.expect_image && imageVerified) {
    parsed = "[BINARY_IMAGE_VERIFIED]";
  } else {
    const raw = bytes.toString("utf8");
    parsed = raw;
    try {
      parsed = JSON.parse(raw);
    } catch {}
  }
  const actual = {
    status: response.status,
    headers: resHeaders,
    body: parsed,
    truncated,
    bytes: size,
    duration_ms: Date.now() - started,
    ...(request.expect_image
      ? { image_verified: imageVerified, image_meta: imageMeta }
      : {}),
  };
  return { actual, public: redact(actual, known), body_sha256: digest };
}
export async function httpExecute(rt, q) {
  need(
    q.authorized === true,
    "AUTHORIZATION_REQUIRED",
    "This action requires an authorized network task.",
  );
  let state = rt.store.read(actionRef(q));
  need(
    state.data.provider === "http",
    "INVALID_PROVIDER",
    "Not an HTTP action.",
  );
  const task = rt.task(q),
    project = rt.store.read(`projects/${q.project}/project.json`),
    origins = project.data.integrations?.http?.allowed_origins;
  const request = state.data.payload;
  const method = validateRequest(request, origins);
  need(
    state.data.effect === "write" ||
      ["GET", "HEAD", "OPTIONS"].includes(method),
    "EFFECT_MISMATCH",
    "Mutating methods require a write action.",
  );
  if (request.readback) {
    const rb = request.readback;
    const target = new URL(rb.url, new URL(request.url).origin);
    need(
      target.origin === new URL(request.url).origin,
      "ORIGIN_NOT_ALLOWED",
      "Readback must remain on the same origin.",
    );
    need(
      !rb.method || rb.method === "GET",
      "INVALID_INPUT",
      "Readback must be GET.",
    );
    validateRequest({ ...rb, url: target.href }, origins);
  }
  rejectPlainSecrets(request);
  const context = task.r.data.context,
    scope = {
      workspace_id: rt.store.read("workspace.json").data.id,
      project: q.project,
      system: q.system ?? context.systems?.[0]?.system,
      environment: context.environment,
      service: "http",
      ...(q.role ? { role: q.role } : {}),
    };
  need(
    !q.system ||
      context.systems?.some(
        (x) => x.project === q.project && x.system === q.system,
      ),
    "CREDENTIAL_SCOPE",
    "System is outside the task context.",
  );
  need(
    !q.role || context.roles?.includes(q.role),
    "CREDENTIAL_SCOPE",
    "Role is outside the task context.",
  );
  let credential,
    session,
    known = [];
  if (request.session_ref) {
    session = resolveAuthSession(
      rt.store.root,
      request.session_ref,
      scope,
      request.auth?.channel ?? "api",
    );
    known = Object.values(session.value);
  } else if (request.credential_ref) {
    credential = new Vault(rt.store.root).resolve(
      request.credential_ref,
      scope,
    );
    known = Object.values(credential.value);
  }
  await actionCommand(rt, {
    ...q,
    action: "action.dispatch",
    expected_revision: q.expected_revision,
  });
  state = rt.store.read(actionRef(q));
  try {
    const observed = await fetchObserved(request, {
        origins,
        credential,
        session,
        known,
        workspace: rt.store.root,
      }),
      checks = assertions(observed.actual, request.expect ?? []);
    let readback = null;
    if (request.readback) {
      const rb = { ...request.readback };
      rb.url = String(rb.url).replace(/\{([a-zA-Z0-9_.]+)\}/g, (_, p) => {
        const value = at(observed.actual, p);
        need(
          ["string", "number"].includes(typeof value),
          "READBACK_BINDING",
          "Readback target missing.",
        );
        return encodeURIComponent(value);
      });
      rb.url = new URL(rb.url, new URL(request.url).origin).href;
      need(
        new URL(rb.url).origin === new URL(request.url).origin,
        "ORIGIN_NOT_ALLOWED",
        "Readback must remain on the same origin.",
      );
      need(
        !rb.method || rb.method === "GET",
        "INVALID_INPUT",
        "Readback must be GET.",
      );
      readback = await fetchObserved(
        { ...rb, auth: request.auth },
        { origins, credential, session, known, workspace: rt.store.root },
      );
      checks.push(
        ...assertions(readback.actual, rb.expect ?? []).map((x) => ({
          ...x,
          readback: true,
        })),
      );
    }
    const imageCheckOk =
      (!request.expect_image || observed.actual.image_verified === true) &&
      (!request.readback?.expect_image ||
        readback?.actual.image_verified === true);
    const hasChecks =
      checks.length > 0 ||
      Boolean(request.expect_image) ||
      Boolean(request.readback?.expect_image);
    const passed =
      hasChecks &&
      checks.every((x) => x.passed) &&
      imageCheckOk &&
      !observed.actual.truncated &&
      (!readback || !readback.actual.truncated);
    const verified =
      state.data.effect !== "write" ||
      (!!readback &&
        passed &&
        request.readback.expect?.some((c) => c.path.startsWith("body.")));
    return await rt.store.locked(() => {
      const current = rt.store.read(actionRef(q));
      const evidence = saveEvidence(rt, q, "http-response", {
        request: redact(request, known),
        response: observed.public,
        body_sha256: observed.body_sha256,
        checks,
        readback: readback?.public ?? null,
      });
      let raw_ref = null;
      if (
        JSON.stringify(observed.actual) !== JSON.stringify(observed.public) &&
        process.env.VERIFORGE_VAULT_KEY
      ) {
        raw_ref = `evidence:${scope.workspace_id}:${q.operation}`;
        const vault = new Vault(rt.store.root),
          status = vault.status(raw_ref);
        vault.put({
          ref: raw_ref,
          scope: {
            ...scope,
            system: scope.system ?? "api",
            environment: scope.environment ?? "unspecified",
            service: "evidence",
          },
          value: { response: JSON.stringify(observed.actual) },
          expected_revision: status.revision ?? 0,
        });
      }
      current.data = {
        ...current.data,
        status: verified ? "completed" : "unknown",
        effect_result:
          state.data.effect === "write"
            ? verified
              ? "applied"
              : "unknown"
            : "not_applicable",
        result: {
          response: observed.public,
          checks,
          assertions_passed: passed,
          raw_private_ref: raw_ref,
          capture_complete: !observed.actual.truncated,
          redacted_fields_present:
            JSON.stringify(observed.actual) !== JSON.stringify(observed.public),
          raw_capture_saved: !!raw_ref,
        },
        receipt_artifacts: [evidence],
        completed_at: now(),
      };
      const r = rt.store.write(actionRef(q), current.data, current.revision);
      return {
        path: actionRef(q),
        revision: r.revision,
        status: r.data.status,
        result: r.data.result,
        evidence,
        external_action_executed: true,
        business_verdict:
          state.data.effect === "write" && !verified
            ? "needs_verification"
            : hasChecks
              ? passed
                ? "passed"
                : "failed"
              : "not_evaluated",
      };
    });
  } catch (e) {
    await rt.store.locked(() => {
      const r = rt.store.read(actionRef(q));
      r.data = {
        ...r.data,
        status: "unknown",
        effect_result:
          state.data.effect === "write" ? "unknown" : "not_applicable",
        last_error: e instanceof Fault ? e.code : "TRANSPORT_UNKNOWN",
        completed_at: now(),
      };
      rt.store.write(actionRef(q), r.data, r.revision);
    });
    throw new Fault(
      "ACTION_UNKNOWN",
      "Action result needs reconciliation; it will not be automatically replayed.",
    );
  }
}
