import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { fixture } from "./helpers.mjs";
import { execute } from "../skills/qa-workflow/scripts/qa.mjs";

test("prototype.extract reads multi-page HTML including hidden panels, embedded images, external links, and file.inspect verifies attachments", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veriforge-proto-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const imgFile = path.join(dir, "formula.png");
  const pngBuf = await sharp({
    create: { width: 64, height: 32, channels: 4, background: { r: 240, g: 240, b: 240, alpha: 1 } },
  })
    .png()
    .toBuffer();
  fs.writeFileSync(imgFile, pngBuf);

  fs.writeFileSync(
    path.join(dir, "01-overview.html"),
    `<!doctype html><html><head><title>Approval Overview</title></head><body>
      <h1>Main Flow</h1>
      <p>Submit order for review.</p>
      <div style="display:none">Hidden dynamic panel: overdue after 2 workdays.</div>
      <div class="panel_state">Revision v2: reject requires reason.</div>
      <img src="formula.png" alt="SLA formula" />
      <a href="https://docs.example.test/external-policy">External Policy</a>
    </body></html>`,
  );
  fs.writeFileSync(
    path.join(dir, "02-detail.html"),
    `<!doctype html><html><head><title>Detail Page</title></head><body><p>Read-only fields.</p></body></html>`,
  );

  // Works standalone without a workspace
  const res = await execute(undefined, {
    action: "prototype.extract",
    source_path: dir,
  });
  assert.equal(res.page_count, 2);
  assert.equal(res.total_images, 1);
  assert.deepEqual(res.external_links, ["https://docs.example.test/external-policy"]);
  const p1 = res.pages.find((p) => p.page === "01-overview.html");
  assert.ok(p1.text.includes("overdue after 2 workdays"));
  assert.ok(p1.text.includes("reject requires reason"));
  assert.equal(p1.hidden_blocks, 2);
  assert.equal(p1.images[0].exists, true);
  assert.equal(res.coverage_table[0].review_status, "needs_multimodal_image_read");
  assert.match(res.coverage_markdown, /01-overview\.html/);

  const imgInspect = await execute(undefined, {
    action: "file.inspect",
    path: imgFile,
  });
  assert.equal(imgInspect.exists, true);
  assert.equal(imgInspect.is_image, true);
  assert.equal(imgInspect.image_meta.width, 64);
  assert.equal(imgInspect.bytes, pngBuf.length);

  const txtInspect = await execute(undefined, {
    action: "file.inspect",
    path: path.join(dir, "02-detail.html"),
  });
  assert.equal(txtInspect.exists, true);
  assert.equal(txtInspect.is_image, false);
});

test("ui.module.list indexes modules, supports multi-env/role scopes, inline template params, and write guidance", async (t) => {
  const f = await fixture(t);
  await f.evidence("page-proof");
  await f.task();

  const ro = await f.call({
    action: "ui.module.register",
    module: "query-order-detail",
    evidence: ["page-proof"],
    basis: "Observed read-only query and detail view",
    expected_revision: 0,
    definition: {
      status: "verified",
      purpose: "Search order by ID and read detail summary",
      scope: {
        project: "demo",
        system: "web",
        environments: ["fixture", "staging"],
        roles: ["tester", "reviewer"],
      },
      steps: [
        {
          tool: "navigate_page",
          arguments: { url: "https://qa.example.test/orders/${order_id}" },
          effect: "read",
          check: "Detail heading shows order ID",
        },
      ],
    },
  });
  assert.equal(ro.guidance, undefined);

  const wr = await f.call({
    action: "ui.module.register",
    module: "submit-form",
    evidence: ["page-proof"],
    basis: "Observed form submit",
    expected_revision: 0,
    definition: {
      status: "verified",
      scope: { project: "demo", system: "web", environment: "fixture", role: "tester" },
      steps: [
        {
          tool: "click",
          arguments: { uid: "${submit_uid}" },
          effect: "write",
          check: "Saved state confirmed",
        },
      ],
    },
  });
  assert.match(wr.guidance, /read-only/i);

  const roList = await f.call({
    action: "ui.module.list",
    environment: "staging",
    role: "reviewer",
    readonly_only: true,
  });
  assert.equal(roList.total, 1);
  assert.equal(roList.items[0].module, "query-order-detail");
  assert.equal(roList.items[0].has_write_effect, false);

  const planned = await f.call({
    action: "ui.plan",
    task: "task1",
    operation: "plan-query-1",
    module: "query-order-detail",
    parameters: { order_id: "ORD-9001" },
    page_verified: true,
    page_evidence: "page-proof",
    authorization_basis: "Authorized read-only check",
  });
  const actionRec = await f.call({
    action: "action.read",
    operation: "plan-query-1",
  });
  assert.equal(
    actionRec.data.payload.steps[0].arguments.url,
    "https://qa.example.test/orders/ORD-9001",
  );
  assert.equal(planned.external_action_executed, false);
});

test("screenshot.annotate avoids overlapping label boxes, supports small callouts, and flags CJK font review", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "veriforge-ann-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, "base.png"),
    output = path.join(dir, "out.png");
  await sharp({
    create: { width: 800, height: 500, channels: 4, background: { r: 250, g: 250, b: 252, alpha: 1 } },
  })
    .png()
    .toFile(input);

  const res = await execute(undefined, {
    action: "screenshot.annotate",
    input,
    output,
    synthetic: true,
    annotations: [
      { box: [100, 120, 180, 40], label: "按钮对齐偏移且英文MixedLabel超长自动折行" },
      { box: [110, 130, 32, 24], label: "清除图标未悬停不可见" },
    ],
  });
  assert.equal(res.cjk_labels_present, true);
  assert.ok(res.font_note);
  const manifest = JSON.parse(fs.readFileSync(res.evidence, "utf8"));
  assert.equal(manifest.placed_labels.length, 2);
  const [a, b] = manifest.placed_labels;
  const separated =
    a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
  assert.equal(separated, true, "Adjacent annotation labels should not overlap");
});

test("context.read supports cross-requirement project scope and workspace.doctor reports workspace health", async (t) => {
  const f = await fixture(t);
  const tempFile = path.join(f.dir, "ephemeral-source.json");
  fs.writeFileSync(tempFile, JSON.stringify({ ok: true }));
  await f.call({
    action: "artifact.import",
    artifact: "proof-src",
    source_path: tempFile,
    purpose: "Confirmed rule evidence",
  });
  // Simulate cross-machine restore where original source path is gone, while managed snapshot stays intact
  fs.unlinkSync(tempFile);

  await f.call({
    action: "context.record",
    context: "proj-rules",
    question: "Role scope",
    entries: [
      {
        provider: "user",
        kind: "rule",
        status: "confirmed",
        scope: { project: "demo" },
        reference: "confirmed-in-r1",
        summary: "Managers can view regional orders only",
        artifact: "proof-src",
      },
      {
        provider: "user",
        kind: "inference",
        status: "candidate",
        scope: { project: "demo" },
        reference: "guess-in-r1",
        summary: "Unconfirmed draft assumption",
        artifact: "proof-src",
      },
    ],
    expected_revision: 0,
  });

  await f.call({
    action: "requirement.create",
    requirement: "r2",
    title: "Follow-up feature",
    systems: [{ project: "demo", system: "web" }],
  });

  const plan = await f.call({
    action: "context.plan",
    requirement: "r2",
    stage: "analysis",
    question: "Who sees regional orders?",
  });
  assert.ok(plan.dedup_and_master_ref_guidance);

  const projCtx = await f.call({
    action: "context.read",
    requirement: "r2",
    scope: "project",
  });
  assert.equal(projCtx.scope, "project");
  assert.equal(projCtx.total, 1);
  assert.equal(projCtx.items[0].source_requirement, "r1");
  assert.match(projCtx.items[0].summary, /regional orders/);

  // workspace.doctor checks snapshots, provenance warning, browser profiles, and unresolved actions
  await f.task();
  await f.call({
    action: "browser.profile.create",
    task: "task1",
    profile: "doc-prof",
  });
  t.after(async () => {
    await f
      .call({
        action: "browser.profile.cleanup",
        profile: "doc-prof",
        expected_revision: 1,
      })
      .catch(() => {});
  });
  const doc = await f.call({ action: "workspace.doctor" });
  assert.equal(doc.healthy, true);
  assert.equal(doc.summary.snapshot_missing, 0);
  assert.equal(doc.summary.provenance_source_unavailable, 1);
  assert.equal(doc.summary.active_browser_profiles, 1);
  assert.ok(
    doc.warnings.some((w) => w.code === "PROVENANCE_SOURCE_UNAVAILABLE"),
  );
  assert.ok(doc.warnings.some((w) => w.code === "ACTIVE_BROWSER_PROFILES"));
});
