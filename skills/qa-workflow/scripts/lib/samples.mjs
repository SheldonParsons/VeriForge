import { need, object, text, slug, receipt, now } from "./store.mjs";
import { page, base } from "./runtime.mjs";
import { rejectPlainSecrets } from "./vault.mjs";

export const SAMPLE_ACTIONS = new Set([
  "sample.record",
  "sample.list",
  "handoff.card",
]);

const CLEANUP_STATES = [
  "active",
  "cleaned",
  "retained_as_evidence",
  "not_required",
];

function sampleRef(prefix, id) {
  return `${prefix}/samples/${slug(id)}.json`;
}

function listSamples(rt, q) {
  const scope = q.scope ?? "requirement";
  need(
    ["requirement", "project"].includes(scope),
    "INVALID_INPUT",
    "Sample list scope must be requirement or project.",
  );
  const project = slug(q.project);
  rt.store.read(`projects/${project}/project.json`);
  const pattern =
    scope === "project"
      ? `projects/${project}/requirements/*/samples/*.json`
      : `${base(q)}/samples/*.json`;
  if (scope === "requirement") rt.req(q);
  const items = rt.store
    .refs(pattern)
    .map((ref) => {
      const r = rt.store.read(ref);
      return { path: ref, revision: r.revision, ...r.data };
    })
    .filter(
      (s) =>
        (!q.readonly_only || s.readonly_protected === true) &&
        (!q.active_only || s.cleanup_status === "active") &&
        (!q.environment || s.environment === q.environment) &&
        (!q.entity_type || s.entity_type === q.entity_type),
    );
  return {
    scope,
    ...page(items, q),
    readonly_protected_count: items.filter((x) => x.readonly_protected).length,
    active_count: items.filter((x) => x.cleanup_status === "active").length,
  };
}

function classifyFollowup(f) {
  const hay = `${f.title ?? ""} ${f.next ?? ""}`.toLowerCase();
  if (
    /(产品|规则|口径|确认|原型|需求|product|confirm|clarif|spec|rule)/.test(hay)
  )
    return "pending_product_confirmation";
  if (
    f.status === "waiting" ||
    /(账号|权限|环境|部署|数据|前置|阻塞|token|account|env|deploy|block|prereq)/.test(
      hay,
    )
  )
    return "blocking_prerequisites";
  return "other_open";
}

function buildHandoffCard(rt, q) {
  const { prefix } = rt.req(q);
  const resumed = rt.resume({ ...q, limit: q.limit ?? 50 });
  const reqSamples = listSamples(rt, {
    ...q,
    scope: "requirement",
    limit: 100,
  });
  const projectProtected = listSamples(rt, {
    project: q.project,
    scope: "project",
    readonly_only: true,
    limit: 100,
  });

  // Read requirement context entries (both confirmed and superseded)
  const ctxEntries = rt.store.refs(`${prefix}/context/*.json`).flatMap((ref) => {
    const r = rt.store.read(ref);
    return r.data.entries.map((e) => ({
      provider: e.provider,
      kind: e.kind,
      status: e.status,
      reference: e.reference,
      summary: e.summary.slice(0, 240),
      scope: e.scope,
      claim_key: e.claim_key ?? null,
    }));
  });
  const activeRules = ctxEntries.filter((e) => e.status === "confirmed");
  const supersededRules = ctxEntries.filter((e) => e.status === "superseded");

  // Read local bug drafts
  const bugs = rt.store.refs(`${prefix}/bugs/*.json`).map((ref) => {
    const r = rt.store.read(ref);
    return {
      bug: r.data.bug,
      title: r.data.title,
      status: r.data.status,
      remote_id: r.data.remote?.id ?? null,
      remote_status: r.data.remote?.status ?? null,
      markdown: `${prefix}/bugs/${r.data.bug}.md`,
    };
  });

  const gaps = {
    blocking_prerequisites: [],
    pending_product_confirmation: [],
    other_open: [],
  };
  for (const f of resumed.followups.items) {
    gaps[classifyFollowup(f)].push({
      followup: f.followup,
      title: f.title,
      status: f.status,
      next: f.next,
      owner_ref: f.owner_ref ?? null,
    });
  }

  const deliverables = resumed.deliverables.items.map((d) => ({
    deliverable: d.deliverable,
    role: d.role,
    title: d.title,
    status: d.status,
    artifact: d.artifact.artifact,
    sha256: d.artifact.sha256,
    external_ref: d.external_ref ?? null,
  }));

  const activeTasks = resumed.tasks.filter((t) =>
    ["active", "paused"].includes(t.status),
  );
  const stopPoint = {
    next: resumed.requirement.next || "Not recorded",
    active_or_paused_tasks: activeTasks.map((t) => ({
      task: t.task,
      owner: t.owner,
      status: t.status,
      run: t.run,
      scope: t.scope,
      note: t.note,
    })),
    stages: resumed.requirement.stages,
    runs: resumed.runs,
  };

  const concurrencyBoundary = {
    held_resources: resumed.held_resources,
    unconfirmed_operations: resumed.unconfirmed_operations,
    restored_review_required: resumed.restored_review_required,
    rules: [
      "Verify prior executor has stopped before taking over active/paused tasks.",
      "Do not concurrently mutate the same page, business entity, or Mind document.",
      "Reconcile unknown/dispatched writes by business key before any retry.",
    ],
  };

  const card = {
    generated_at: now(),
    project: q.project,
    requirement: q.requirement,
    title: resumed.requirement.title,
    goal_and_stop_point: stopPoint,
    canonical_entries: deliverables,
    rules: {
      active_confirmed: activeRules,
      retracted_or_superseded: supersededRules,
    },
    samples_and_tickets: {
      active_samples: reqSamples.items.filter(
        (s) => s.cleanup_status === "active" || s.t0_timestamp,
      ),
      readonly_protected_samples: projectProtected.items,
      bugs,
    },
    remaining_gaps: gaps,
    next_and_concurrency: concurrencyBoundary,
    external_action_executed: false,
  };

  const lines = [
    `# 30 秒交接卡片：${resumed.requirement.title} (${q.project}/${q.requirement})`,
    "",
    "## 1. 目标、阶段与明确停点",
    `- 下一步：${stopPoint.next}`,
    ...Object.entries(stopPoint.stages).map(
      ([k, v]) => `- 阶段 ${k}：${v.status}${v.basis ? `（${v.basis}）` : ""}`,
    ),
    ...(stopPoint.active_or_paused_tasks.length
      ? stopPoint.active_or_paused_tasks.map(
          (t) =>
            `- 任务 ${t.task} [${t.status}] owner=${t.owner} run=${t.run ?? "-"}：${t.scope}${t.note ? `（${t.note}）` : ""}`,
        )
      : ["- 当前无活跃/暂停任务"]),
    ...(stopPoint.runs.length
      ? stopPoint.runs.map(
          (r) =>
            `- 运行 ${r.run}：${JSON.stringify(r.recorded_results)}，独立 BUG ${r.distinct_bug_count}，待同步 ${r.pending_sync}`,
        )
      : []),
    "",
    "## 2. 唯一正式文件入口",
    ...(deliverables.length
      ? deliverables.map(
          (d) =>
            `- [${d.role}/${d.status}] ${d.title} → artifact=${d.artifact} (sha256=${d.sha256.slice(0, 12)})${d.external_ref ? ` · ${d.external_ref}` : ""}`,
        )
      : ["- 暂无已登记交付物"]),
    "",
    "## 3. 现行有效口径与已撤回旧结论",
    ...(activeRules.length
      ? activeRules.map(
          (r) => `- [有效/${r.kind}] ${r.summary}（来源：${r.reference}）`,
        )
      : ["- 暂无已登记确认口径"]),
    ...(supersededRules.length
      ? supersededRules.map(
          (r) => `- [已撤回/替代] ${r.summary}（来源：${r.reference}）`,
        )
      : []),
    "",
    "## 4. 活跃单据、精确时间起点 T0 与只读保护样本",
    ...(card.samples_and_tickets.active_samples.length
      ? card.samples_and_tickets.active_samples.map(
          (s) =>
            `- [样本/${s.entity_type}] ${s.entity_id} (env=${s.environment}, status=${s.cleanup_status}${s.t0_timestamp ? `, T0=${s.t0_timestamp}` : ""}${s.exclusive ? ", 独占" : ""})`,
        )
      : ["- 无活跃测试样本"]),
    ...(projectProtected.items.length
      ? projectProtected.items.map(
          (s) =>
            `- [只读保护·禁止改删] ${s.entity_type}:${s.entity_id} (${s.requirement}/${s.environment}) — ${s.protection_reason}`,
        )
      : ["- 无只读保护样本"]),
    ...(bugs.length
      ? bugs.map(
          (b) =>
            `- [BUG] ${b.bug} (${b.status}${b.remote_id ? ` / remote=${b.remote_id}` : ""}) ${b.title} → ${b.markdown}`,
        )
      : []),
    "",
    "## 5. 剩余缺口",
    `- 前置阻塞 (${gaps.blocking_prerequisites.length})：${gaps.blocking_prerequisites.map((g) => `${g.title}→${g.next}`).join("；") || "无"}`,
    `- 待产品确认 (${gaps.pending_product_confirmation.length})：${gaps.pending_product_confirmation.map((g) => `${g.title}→${g.next}`).join("；") || "无"}`,
    ...(gaps.other_open.length
      ? [
          `- 其他待办 (${gaps.other_open.length})：${gaps.other_open.map((g) => `${g.title}→${g.next}`).join("；")}`,
        ]
      : []),
    "",
    "## 6. 下一步与防并发边界",
    `- 在途/未知操作：${resumed.unconfirmed_operation_count}；占用资源：${resumed.held_resource_count}；恢复待复核：${resumed.restored_review_required}`,
    "- 严禁并发修改同一页面、单据或思维导图；未知写结果先按业务键回查，禁止盲重放。",
    "",
  ];

  return { ...card, markdown: lines.join("\n") };
}

export async function sampleAction(rt, q) {
  if (q.action === "sample.list") {
    rt.store.ready();
    return listSamples(rt, q);
  }
  if (q.action === "handoff.card") {
    rt.store.ready();
    return buildHandoffCard(rt, q);
  }
  return rt.store.locked(() => {
    rt.store.ready();
    rt.store.requireV3();
    const { prefix, r: req } = rt.req(q);
    if (q.task) rt.task(q, false);
    else rt.coordinator(q, req);
    need(!req.data.archived, "ARCHIVED", "Reopen first.");
    const id = slug(q.sample),
      ref = sampleRef(prefix, id),
      old = rt.store.read(ref, true);
    const readonlyProtected = q.readonly_protected === true;
    const exclusive = q.exclusive === true;
    if (old?.data.readonly_protected) {
      if (!readonlyProtected)
        text(q.unprotect_basis, "unprotect_basis", 1000);
      need(
        !exclusive,
        "SAMPLE_PROTECTED",
        "Cannot claim a readonly-protected sample for exclusive destructive testing without unprotecting it first.",
      );
    }
    need(
      !(readonlyProtected && exclusive),
      "INVALID_INPUT",
      "A sample cannot be both readonly_protected and exclusive for destructive mutation.",
    );
    const cleanupStatus = q.cleanup_status ?? "active";
    need(
      CLEANUP_STATES.includes(cleanupStatus),
      "INVALID_STATE",
      "Invalid sample cleanup status.",
    );
    if (readonlyProtected)
      text(q.protection_reason, "protection_reason", 1000);
    let t0 = null;
    if (q.t0_timestamp !== undefined && q.t0_timestamp !== null) {
      const s = text(q.t0_timestamp, "t0_timestamp", 64);
      need(
        !Number.isNaN(Date.parse(s)),
        "INVALID_INPUT",
        "t0_timestamp must be a valid ISO-8601 timestamp.",
      );
      t0 = s;
    }
    const cases = q.cases ?? [];
    need(
      Array.isArray(cases) && cases.every((c) => typeof c === "string" && c),
      "INVALID_INPUT",
      "cases must be an array of scenario identifiers.",
    );
    const data = {
      kind: "test_sample",
      project: q.project,
      requirement: q.requirement,
      sample: id,
      entity_type: text(q.entity_type, "entity_type", 80),
      entity_id: text(q.entity_id, "entity_id", 200),
      environment: text(q.environment, "environment", 80),
      system: q.system ? text(q.system, "system", 80) : null,
      prefix: q.prefix ? text(q.prefix, "prefix", 80) : null,
      owner_task: q.task ?? null,
      exclusive,
      readonly_protected: readonlyProtected,
      protection_reason: readonlyProtected ? q.protection_reason : null,
      unprotect_basis:
        old?.data.readonly_protected && !readonlyProtected
          ? q.unprotect_basis
          : null,
      t0_timestamp: t0,
      cleanup_status: cleanupStatus,
      cases: [...new Set(cases.map(slug))].sort(),
      basis: text(q.basis, "basis", 1000),
      recorded_at: now(),
    };
    rejectPlainSecrets(data);
    return receipt(ref, rt.store.write(ref, data, q.expected_revision), {
      external_action_executed: false,
    });
  });
}
