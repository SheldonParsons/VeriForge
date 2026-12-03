import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fixture, error } from "./helpers.mjs";

test("batch artifact import, case recording, Mind batch plan with zero-garble check, and batch sync", async (t) => {
  const f = await fixture(t);
  const p1 = path.join(f.dir, "ev1.json"),
    p2 = path.join(f.dir, "ev2.json"),
    mindSrc = path.join(f.dir, "mind.json"),
    okRb = path.join(f.dir, "rb-ok.json"),
    badRb = path.join(f.dir, "rb-garbled.json");
  fs.writeFileSync(p1, JSON.stringify({ step: 1 }));
  fs.writeFileSync(p2, JSON.stringify({ step: 2 }));
  fs.writeFileSync(mindSrc, JSON.stringify([{ title: "First" }, { title: "Second" }]));
  fs.writeFileSync(okRb, JSON.stringify({ saved: true, title: "中文节点正常" }));
  fs.writeFileSync(badRb, JSON.stringify({ saved: true, title: "中文节点\uFFFD乱码" }));

  const imp = await f.call({
    action: "artifact.import.batch",
    items: [
      { artifact: "ev1", source_path: p1, purpose: "Proof 1" },
      { artifact: "ev2", source_path: p2, purpose: "Proof 2" },
      { artifact: "mind-src", source_path: mindSrc, purpose: "Case source" },
      { artifact: "rb-ok", source_path: okRb, purpose: "Mind readback ok" },
      { artifact: "rb-bad", source_path: badRb, purpose: "Mind readback garbled" },
    ],
  });
  assert.equal(imp.count, 5);

  await f.task();
  const rec = await f.call({
    action: "case.record.batch",
    task: "task1",
    items: [
      {
        case: "case1",
        case_title: "First",
        status: "passed",
        basis: "Verified step 1",
        evidence: ["ev1"],
        expected_revision: 0,
      },
      {
        case: "case2",
        case_title: "Second",
        status: "failed",
        basis: "Mismatch at step 2",
        evidence: ["ev2"],
        bugs: ["bug-1"],
        expected_revision: 0,
      },
    ],
  });
  assert.equal(rec.count, 2);
  assert.equal(rec.run, "run1");

  await f.call({
    action: "binding.set",
    binding: "b1",
    carrier: "mind",
    case: "case1",
    artifact: "mind-src",
    locator: { document_ref: "doc-1", node_id: "n1" },
    basis: "Mapped node 1",
    expected_revision: 0,
  });
  await f.call({
    action: "binding.set",
    binding: "b2",
    carrier: "mind",
    case: "case2",
    artifact: "mind-src",
    locator: { document_ref: "doc-1", node_id: "n2" },
    basis: "Mapped node 2",
    expected_revision: 0,
  });

  // Small batch cap enforced
  await assert.rejects(
    f.call({
      action: "mind.plan.batch",
      task: "task1",
      operation: "mind-too-big",
      bindings: ["b1", "b2"],
      max_batch_size: 1,
      window_key: "w1",
      document_revision: "rev-1",
      authorization_basis: "Authorized sync",
    }),
    error("BATCH_TOO_LARGE"),
  );

  // Plan 2 nodes in one batch transaction
  const planned = await f.call({
    action: "mind.plan.batch",
    task: "task1",
    operation: "mind-batch-1",
    bindings: ["b1", "b2"],
    window_key: "w1",
    document_revision: "rev-1",
    authorization_basis: "Authorized sync",
  });
  assert.equal(planned.external_action_executed, false);
  const dispatched = await f.call({
    action: "action.dispatch",
    task: "task1",
    operation: "mind-batch-1",
    expected_revision: 1,
  });
  assert.equal(dispatched.host_call.arguments.operations.length, 4);

  // Garbled U+FFFD readback is rejected
  await assert.rejects(
    f.call({
      action: "action.record",
      task: "task1",
      operation: "mind-batch-1",
      status: "completed",
      effect_result: "applied",
      save_verified: true,
      readback_artifact: "rb-bad",
      marker_readbacks: [
        { node_id: "n1", marker: "100" },
        { node_id: "n2", marker: "error" },
      ],
      tool_result: { ok: true },
      note: "Saved and read back",
      expected_revision: 2,
    }),
    error("GARBLED_TEXT_DETECTED"),
  );

  // Clean readback succeeds
  const recorded = await f.call({
    action: "action.record",
    task: "task1",
    operation: "mind-batch-1",
    status: "completed",
    effect_result: "applied",
    save_verified: true,
    readback_artifact: "rb-ok",
    marker_readbacks: [
      { node_id: "n1", marker: "100" },
      { node_id: "n2", marker: "error" },
    ],
    tool_result: { ok: true },
    note: "Saved and read back cleanly",
    expected_revision: 2,
  });
  assert.equal(recorded.revision, 3);

  const synced = await f.call({
    action: "case.sync.batch",
    task: "task1",
    receipt: "rb-ok",
    items: [
      { case: "case1", expected_revision: 1 },
      { case: "case2", expected_revision: 1 },
    ],
  });
  assert.equal(synced.count, 2);
  assert.equal(
    (await f.call({ action: "run.summary", run: "run1" })).pending_sync,
    0,
  );
});

test("retest_runs preserves original failures while computing effective status in run.summary and delivery.audit", async (t) => {
  const f = await fixture(t);
  await f.evidence("cases", [{ 场景: "First" }, { 场景: "Second" }]);
  await f.evidence("identity", {
    case_ids_in_display_order: ["case1", "case2"],
  });
  await f.evidence("map", {
    source_artifact: "cases",
    identity_artifact: "identity",
    cases: [
      { id: "case1", title: "First" },
      { id: "case2", title: "Second" },
    ],
  });
  await f.evidence("proof1");
  await f.evidence("proof2");
  await f.task();
  await f.call({
    action: "case.record.batch",
    task: "task1",
    items: [
      {
        case: "case1",
        case_title: "First",
        status: "passed",
        basis: "Baseline pass",
        evidence: ["proof1"],
        expected_revision: 0,
      },
      {
        case: "case2",
        case_title: "Second",
        status: "failed",
        basis: "Baseline failure",
        evidence: ["proof1"],
        expected_revision: 0,
      },
    ],
  });
  // Targeted retest task on run2 for case2 only
  await f.call({
    action: "task.create",
    task: "retest-task",
    owner: "lead",
    scope: "Targeted retest after fix",
    run: "run2",
    cases: ["case2"],
    context: { environment: "fixture", roles: ["tester"] },
  });
  await f.call({
    action: "case.record",
    task: "retest-task",
    case: "case2",
    case_title: "Second",
    status: "passed",
    basis: "Verified fix on new data",
    evidence: ["proof2"],
    expected_revision: 0,
  });

  const summary = await f.call({
    action: "run.summary",
    run: "run1",
    retest_runs: ["run2"],
  });
  assert.equal(summary.recorded_results.failed, 1);
  assert.equal(summary.preserved_original_failures, 1);
  assert.equal(summary.effective_results.passed, 2);
  assert.equal(summary.effective_results.failed, 0);
  assert.equal(summary.retested_cases.length, 1);
  assert.equal(summary.retested_cases[0].baseline_status, "failed");
  assert.equal(summary.retested_cases[0].effective_status, "passed");

  const audit = await f.call({
    action: "delivery.audit",
    case_map_artifact: "map",
    runs: ["run1"],
    retest_runs: ["run2"],
  });
  assert.equal(audit.ready, true);
  assert.deepEqual(audit.counts, { passed: 1, failed: 1 });
  assert.deepEqual(audit.effective_counts, { passed: 2 });
  assert.equal(audit.retested_cases.length, 1);
});

test("sample ledger enforces readonly protection across requirements and powers the 30-second handoff card", async (t) => {
  const f = await fixture(t);
  await f.evidence("spec", { synthetic: true });
  await f.call({
    action: "deliverable.set",
    deliverable: "case-set-main",
    role: "case_set",
    title: "Main mind map",
    artifact: "spec",
    status: "ready",
    basis: "Reviewed cases",
    expected_revision: 0,
  });
  await f.call({
    action: "context.record",
    context: "rules-1",
    question: "Approval SLA rule",
    entries: [
      {
        provider: "user",
        kind: "rule",
        status: "confirmed",
        scope: { project: "demo" },
        reference: "user-confirmation-v2",
        summary: "Overdue threshold is 2 workdays",
        artifact: "spec",
      },
      {
        provider: "user",
        kind: "rule",
        status: "superseded",
        scope: { project: "demo" },
        reference: "old-proto-v1",
        summary: "Old draft said 24 calendar hours (retracted)",
        artifact: "spec",
      },
    ],
    expected_revision: 0,
  });
  await f.call({
    action: "followup.record",
    followup: "f-env",
    title: "测试环境账号权限未开通",
    status: "waiting",
    basis: "Blocked second role",
    next: "联系管理员开通审批人账号",
    expected_revision: 0,
  });
  await f.call({
    action: "followup.record",
    followup: "f-prod",
    title: "待产品确认超限导入整批拒绝口径",
    status: "open",
    basis: "Ambiguous edge case",
    next: "确认 49+2 含错误行是否整批拒绝",
    expected_revision: 0,
  });

  // Record active sample with T0 and a readonly-protected sample
  await f.call({
    action: "sample.record",
    sample: "order-t0",
    entity_type: "approval",
    entity_id: "SYN-2026-0001",
    environment: "qa",
    prefix: "SYN-R1",
    t0_timestamp: "2026-12-03T02:00:00Z",
    exclusive: true,
    cleanup_status: "active",
    cases: ["case1"],
    basis: "Created for cross-day SLA verification",
    expected_revision: 0,
  });
  await f.call({
    action: "sample.record",
    sample: "preserved-scene",
    entity_type: "order",
    entity_id: "SYN-PROTECTED-99",
    environment: "qa",
    readonly_protected: true,
    protection_reason: "Preserved failure evidence for developer inspection",
    cleanup_status: "retained_as_evidence",
    basis: "Do not modify or delete",
    expected_revision: 0,
  });

  // Protected sample cannot be claimed exclusively or unprotected without basis
  await assert.rejects(
    f.call({
      action: "sample.record",
      sample: "preserved-scene",
      entity_type: "order",
      entity_id: "SYN-PROTECTED-99",
      environment: "qa",
      exclusive: true,
      unprotect_basis: "trying to mutate",
      basis: "Attempt",
      expected_revision: 1,
    }),
    error("SAMPLE_PROTECTED"),
  );

  // Second requirement sees project-wide readonly protected sample
  await f.call({
    action: "requirement.create",
    requirement: "r2",
    title: "Another requirement",
    systems: [{ project: "demo", system: "web" }],
  });
  const projSamples = await f.call({
    action: "sample.list",
    requirement: "r2",
    scope: "project",
    readonly_only: true,
  });
  assert.equal(projSamples.total, 1);
  assert.equal(projSamples.items[0].entity_id, "SYN-PROTECTED-99");

  // 30-second handoff card synthesizes all 6 sections
  const card = await f.call({ action: "handoff.card" });
  assert.equal(card.canonical_entries.length, 1);
  assert.equal(card.rules.active_confirmed.length, 1);
  assert.equal(card.rules.retracted_or_superseded.length, 1);
  assert.equal(card.samples_and_tickets.active_samples.length, 1);
  assert.equal(card.samples_and_tickets.readonly_protected_samples.length, 1);
  assert.equal(card.remaining_gaps.blocking_prerequisites.length, 1);
  assert.equal(card.remaining_gaps.pending_product_confirmation.length, 1);
  assert.match(card.markdown, /SYN-PROTECTED-99/);
  assert.match(card.markdown, /2026-12-03T02:00:00Z/);
  assert.match(card.markdown, /已撤回\/替代/);

  // Samples survive backup and restore
  const bak = path.join(f.dir, "backup.zip");
  await f.call({ action: "backup.create", destination: bak });
  const restored = path.join(f.dir, "restored");
  await f.call({ action: "backup.restore", archive: bak, destination: restored });
  const verified = await f.call({ action: "backup.verify", archive: bak });
  assert.equal(verified.verified, true);
});
