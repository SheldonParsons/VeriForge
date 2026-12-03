import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import sharp from "sharp";
import { fixture, error } from "./helpers.mjs";
import { sha } from "../skills/qa-workflow/scripts/lib/store.mjs";

async function makePng(filePath) {
  const buf = await sharp({
    create: {
      width: 120,
      height: 80,
      channels: 4,
      background: { r: 220, g: 230, b: 240, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  fs.writeFileSync(filePath, buf);
  return buf;
}

test("HTTP supports multipart upload, form-urlencoded close, session channel casing, and binary image verification", async (t) => {
  const f = await fixture(t);
  process.env.VERIFORGE_PRIVATE_DIR = path.join(f.dir, "private");
  process.env.VERIFORGE_VAULT_KEY = "synthetic-key-for-tests-only-123456789";
  t.after(() => {
    delete process.env.VERIFORGE_PRIVATE_DIR;
    delete process.env.VERIFORGE_VAULT_KEY;
  });

  const pngPath = path.join(f.dir, "shot.png");
  const pngBytes = await makePng(pngPath);
  const pngSha = sha(pngBytes);
  const seen = { authHeaders: [], formBodies: [], multipartSeen: false, nocacheSeen: false };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (req.headers.authorization) seen.authHeaders.push(req.headers.authorization);
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      if (u.pathname === "/upload") {
        const ct = String(req.headers["content-type"] ?? "");
        seen.multipartSeen =
          ct.startsWith("multipart/form-data") &&
          raw.toString("latin1").includes("shot.png") &&
          raw.toString("latin1").includes("uid-fixture-1");
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "file-9", ok: seen.multipartSeen }));
      } else if (u.pathname === "/file/file-9") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: "file-9", attached: true }));
      } else if (u.pathname === "/close") {
        const text = raw.toString("utf8");
        seen.formBodies.push(text);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ closed: text.includes("uid=uid-fixture-1") }));
      } else if (u.pathname === "/bug/101") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ id: 101, status: "closed" }));
      } else if (u.pathname === "/image-ok") {
        seen.nocacheSeen =
          u.searchParams.has("_vf_nocache") &&
          String(req.headers["cache-control"] ?? "").includes("no-store");
        res.setHeader("Content-Type", "image/png");
        res.end(pngBytes);
      } else if (u.pathname === "/image-html-200") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end("<html><body>Login required</body></html>");
      } else {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;

  await f.call({
    action: "project.configure",
    expected_revision: 1,
    integrations: { http: { allowed_origins: [origin] } },
  });
  await f.task();

  const scope = {
    workspace_id: f.store.read("workspace.json").data.id,
    project: "demo",
    system: "web",
    environment: "fixture",
    service: "http",
    role: "tester",
  };

  // SSO under test blocks token injection
  await assert.rejects(
    f.call({
      action: "auth.session.acquire",
      session_ref: "qa-account",
      scope,
      value: { token: "synthetic-session-token-abc" },
      sso_under_test: true,
      expected_revision: 0,
    }),
    error("SSO_TEST_NO_INJECTION"),
  );

  // Acquire serial auth session with distinct api_prefix vs browser_prefix
  const acquired = await f.call({
    action: "auth.session.acquire",
    session_ref: "qa-account",
    scope,
    value: { token: "synthetic-session-token-abc" },
    api_prefix: "Bearer",
    browser_prefix: "bearer",
    expires_at: new Date(Date.now() + 3600_000).toISOString(),
    expected_revision: 0,
  });
  assert.equal(acquired.active, true);
  assert.equal(acquired.values_exposed, false);
  assert.equal(
    JSON.stringify(acquired).includes("synthetic-session-token-abc"),
    false,
  );

  // 1. Multipart file upload using api channel (Bearer)
  await f.call({
    action: "action.prepare",
    task: "task1",
    operation: "upload-1",
    provider: "http",
    effect: "write",
    resource: "defect-api",
    authorization_basis: "Authorized fixture upload",
    payload: {
      url: origin + "/upload",
      method: "POST",
      session_ref: "qa-account",
      auth: { channel: "api" },
      multipart: {
        fields: { uid: "uid-fixture-1" },
        files: [{ field: "files", path: pngPath, content_type: "image/png" }],
      },
      expect: [
        { path: "status", equals: 200 },
        { path: "body.ok", equals: true },
      ],
      readback: {
        url: "/file/{body.id}",
        expect: [{ path: "body.attached", equals: true }],
      },
    },
  });
  const up = await f.call({
    action: "http.execute",
    task: "task1",
    operation: "upload-1",
    role: "tester",
    expected_revision: 1,
    authorized: true,
  });
  assert.equal(up.business_verdict, "passed");
  assert.equal(seen.multipartSeen, true);
  assert.equal(seen.authHeaders[0], "Bearer synthetic-session-token-abc");
  assert.equal(
    JSON.stringify(up).includes("synthetic-session-token-abc"),
    false,
  );

  // 2. Form-urlencoded close using browser channel (lowercase bearer)
  await f.call({
    action: "action.prepare",
    task: "task1",
    operation: "close-1",
    provider: "http",
    effect: "write",
    resource: "defect-api",
    authorization_basis: "Authorized fixture close",
    payload: {
      url: origin + "/close",
      method: "POST",
      session_ref: "qa-account",
      auth: { channel: "browser" },
      form: { uid: "uid-fixture-1", comment: "Retested and passed" },
      expect: [{ path: "body.closed", equals: true }],
      readback: {
        url: "/bug/101",
        expect: [{ path: "body.status", equals: "closed" }],
      },
    },
  });
  const cl = await f.call({
    action: "http.execute",
    task: "task1",
    operation: "close-1",
    role: "tester",
    expected_revision: 1,
    authorized: true,
  });
  assert.equal(cl.business_verdict, "passed");
  assert.ok(seen.authHeaders.includes("bearer synthetic-session-token-abc"));

  // 3. Cache-busted binary image verification passes on real PNG
  await f.call({
    action: "action.prepare",
    task: "task1",
    operation: "img-ok",
    provider: "http",
    effect: "read",
    resource: "defect-api",
    authorization_basis: "Verify uploaded image",
    payload: {
      url: origin + "/image-ok",
      no_store: true,
      expect_image: { sha256: pngSha, min_width: 100, min_height: 50 },
    },
  });
  const imgOk = await f.call({
    action: "http.execute",
    task: "task1",
    operation: "img-ok",
    role: "tester",
    expected_revision: 1,
    authorized: true,
  });
  assert.equal(imgOk.business_verdict, "passed");
  assert.equal(imgOk.result.response.image_verified, true);
  assert.equal(imgOk.result.response.image_meta.format, "png");
  assert.equal(seen.nocacheSeen, true);

  // 4. Pseudo-200 HTML error page fails expect_image
  await f.call({
    action: "action.prepare",
    task: "task1",
    operation: "img-html",
    provider: "http",
    effect: "read",
    resource: "defect-api",
    authorization_basis: "Verify broken image rejected",
    payload: {
      url: origin + "/image-html-200",
      no_store: true,
      expect_image: true,
    },
  });
  const imgBad = await f.call({
    action: "http.execute",
    task: "task1",
    operation: "img-html",
    role: "tester",
    expected_revision: 1,
    authorized: true,
  });
  assert.equal(imgBad.business_verdict, "failed");
  assert.equal(imgBad.result.response.image_verified, false);

  // Release session blocks subsequent use
  const released = await f.call({
    action: "auth.session.release",
    session_ref: "qa-account",
    expected_revision: 1,
  });
  assert.equal(released.active, false);
});

test("BUG lifecycle supports configurable fields, draft revision, state transitions, withdrawal, and custom-format UI image audit", async (t) => {
  const f = await fixture(t);
  await f.call({
    action: "project.configure",
    expected_revision: 1,
    integrations: { defect: { required_fields: ["module", "assignee"] } },
  });
  await f.task();
  await f.evidence("proof");
  await f.evidence("readback");

  const rawPng = path.join(f.dir, "raw.png"),
    annPng = path.join(f.dir, "ann.png");
  await makePng(rawPng);
  const ann = await f.call({
    action: "screenshot.annotate",
    input: rawPng,
    output: annPng,
    annotations: [{ box: [10, 10, 40, 20], label: "错位" }],
    synthetic: true,
  });
  await f.call({
    action: "artifact.import.batch",
    items: [
      { artifact: "shot-img", source_path: ann.path, purpose: "Annotated shot" },
      { artifact: "shot-meta", source_path: ann.evidence, purpose: "Shot manifest" },
    ],
  });

  // Draft uses project-configured required_fields
  const draft = await f.call({
    action: "bug.draft",
    task: "task1",
    bug_id: "bug-1",
    fixture_only: true,
    bug: {
      kind: "ui",
      title: "QA-Form-Button misaligned",
      steps: ["Open form page", "Check submit button"],
      actual: "Button overlaps text",
      expected: "Button stays aligned",
      evidence: ["proof"],
      screenshots: [{ image: "shot-img", manifest: "shot-meta" }],
      fields: { module: "form" },
    },
  });
  assert.deepEqual(draft.missing_fields, ["assignee"]);

  // Update revises draft instead of duplicating
  const updated = await f.call({
    action: "bug.update",
    task: "task1",
    bug_id: "bug-1",
    fixture_only: true,
    expected_revision: 1,
    note: "Added assignee",
    bug: {
      kind: "ui",
      title: "QA-Form-Button misaligned",
      steps: ["Open form page", "Check submit button"],
      actual: "Button overlaps text",
      expected: "Button stays aligned",
      evidence: ["proof"],
      screenshots: [{ image: "shot-img", manifest: "shot-meta" }],
      fields: { module: "form", assignee: "dev-a" },
    },
  });
  assert.deepEqual(updated.missing_fields, []);

  // State machine transitions
  await f.call({
    action: "bug.transition",
    bug_id: "bug-1",
    stage: "uid_acquired",
    uid: "uid-100",
    expected_revision: 2,
  });
  await f.call({
    action: "bug.transition",
    bug_id: "bug-1",
    stage: "files_uploaded",
    uploaded_files: ["file-9"],
    evidence: ["proof"],
    expected_revision: 3,
  });
  await f.call({
    action: "bug.transition",
    bug_id: "bug-1",
    stage: "submitted",
    remote: { id: "BUG-101", url: "https://tracker.example.test/bugs/101" },
    readback_artifact: "readback",
    expected_revision: 4,
  });
  await f.call({
    action: "bug.transition",
    bug_id: "bug-1",
    stage: "fields_patched",
    patched_fields: { plan: "sprint-2" },
    readback_artifact: "readback",
    expected_revision: 5,
  });
  await f.call({
    action: "bug.transition",
    bug_id: "bug-1",
    stage: "image_verified",
    image_verified: true,
    readback_artifact: "readback",
    expected_revision: 6,
  });
  await f.call({
    action: "bug.transition",
    bug_id: "bug-1",
    stage: "retested",
    retest_result: "passed",
    evidence: ["proof"],
    expected_revision: 7,
  });
  const closed = await f.call({
    action: "bug.transition",
    bug_id: "bug-1",
    stage: "closed",
    authorized: true,
    readback_artifact: "readback",
    retest_evidence: ["proof"],
    expected_revision: 8,
  });
  assert.equal(closed.status, "closed");
  assert.equal(closed.image_verified, true);

  const listed = await f.call({ action: "bug.list" });
  assert.equal(listed.total, 1);
  assert.equal(listed.items[0].remote_id, "BUG-101");

  // Second bug withdrawn after rule change
  await f.call({
    action: "bug.draft",
    task: "task1",
    bug_id: "bug-2",
    bug: {
      kind: "api",
      title: "Old rule mismatch",
      steps: ["Call API"],
      actual: "Returns 400",
      expected: "Returns 200",
      evidence: ["proof"],
    },
  });
  const withdrawn = await f.call({
    action: "bug.transition",
    bug_id: "bug-2",
    stage: "withdrawn",
    basis: "Product rule changed mid-flight; 400 is now expected.",
    expected_revision: 1,
  });
  assert.equal(withdrawn.status, "withdrawn");

  // Custom bug format still enforces UI image presence & registration in delivery.audit
  await f.evidence("cases", [{ 场景: "First" }]);
  await f.evidence("identity", { case_ids_in_display_order: ["case1"] });
  await f.evidence("map", {
    source_artifact: "cases",
    identity_artifact: "identity",
    cases: [{ id: "case1", title: "First" }],
  });
  const customBugRel = "projects/demo/requirements/r1/bugs/custom.md";
  const customBugPath = f.store.path(customBugRel);
  fs.mkdirSync(path.dirname(customBugPath), { recursive: true });
  fs.writeFileSync(customBugPath, "# Custom format bug\nNo screenshot here.\n");
  await f.call({
    action: "artifact.import",
    artifact: "custom-bug",
    source_path: customBugPath,
    purpose: "Custom bug draft",
  });
  await f.call({
    action: "case.record",
    task: "task1",
    case: "case1",
    case_title: "First",
    status: "failed",
    basis: "Observed UI bug",
    evidence: ["proof"],
    bugs: ["custom"],
    expected_revision: 0,
  });
  const audit = await f.call({
    action: "delivery.audit",
    case_map_artifact: "map",
    runs: ["run1"],
    custom_bug_format_basis: "Team uses custom markdown headings",
    bugs: [{ id: "custom", artifact: "custom-bug", path: customBugRel, kind: "ui" }],
  });
  assert.equal(audit.ready, false);
  assert.ok(audit.issues.some((x) => x.code === "BUG_RESULT_IMAGE_MISSING"));
});

test("isolated browser profile lifecycle creates dedicated temp user-data-dir and cleans it safely", async (t) => {
  const f = await fixture(t);
  await f.task();
  const created = await f.call({
    action: "browser.profile.create",
    task: "task1",
    profile: "ui-run-1",
    basis: "Headless isolation for task1",
  });
  assert.ok(fs.existsSync(created.user_data_dir));
  assert.ok(created.args_hint.some((a) => a.startsWith("--user-data-dir=")));

  const listed = await f.call({ action: "browser.profile.list", active_only: true });
  assert.equal(listed.active_count, 1);
  assert.equal(listed.items[0].exists_on_disk, true);

  const cleaned = await f.call({
    action: "browser.profile.cleanup",
    profile: "ui-run-1",
    expected_revision: 1,
    note: "Task finished",
  });
  assert.equal(cleaned.removed_from_disk, true);
  assert.equal(fs.existsSync(created.user_data_dir), false);
});
