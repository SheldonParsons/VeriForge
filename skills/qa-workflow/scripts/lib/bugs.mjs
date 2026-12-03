import fs from "node:fs";
import sharp from "sharp";
import {
  need,
  object,
  text,
  slug,
  sha,
  receipt,
  atomicBytes,
  now,
} from "./store.mjs";
import { page, base } from "./runtime.mjs";
import { rejectPlainSecrets } from "./vault.mjs";

export const BUG_ACTIONS = new Set([
  "bug.draft",
  "bug.update",
  "bug.list",
  "bug.transition",
]);

const BUG_STAGES = [
  "draft",
  "uid_acquired",
  "files_uploaded",
  "submitted",
  "fields_patched",
  "image_verified",
  "retested",
  "closed",
  "reopened",
  "withdrawn",
];

function requiredDefectFields(rt, project) {
  const proj = rt.store.read(`projects/${slug(project)}/project.json`).data;
  const configured =
    proj.integrations?.defect?.required_fields ??
    proj.integrations?.zentao?.required_fields;
  if (Array.isArray(configured) && configured.every((x) => typeof x === "string"))
    return configured;
  return ["product", "execution", "plan", "version", "assignee"];
}

async function validateBugPayload(rt, task, q) {
  const b = q.bug;
  need(
    object(b) && ["ui", "api"].includes(b.kind),
    "INVALID_BUG",
    "Specify UI or API defect.",
  );
  text(b.title, "title", 300);
  text(b.actual, "actual");
  text(b.expected, "expected");
  need(
    Array.isArray(b.steps) &&
      b.steps.length &&
      b.steps.every((x) => typeof x === "string" && x.trim()),
    "INVALID_BUG",
    "Reproducible numbered steps required.",
  );
  const evidence = rt.pins(task.prefix, b.evidence ?? []);
  need(evidence.length, "EVIDENCE_REQUIRED", "Defect evidence required.");
  const images = [];
  if (b.kind === "ui") {
    need(
      b.screenshots?.length,
      "SCREENSHOT_REQUIRED",
      "UI defects require an annotated real screenshot.",
    );
    for (const pair of b.screenshots) {
      const screenshot = rt.artifact(task.prefix, pair.image),
        manifest = rt.artifact(task.prefix, pair.manifest);
      const m = JSON.parse(
        fs.readFileSync(rt.store.path(manifest.data.path)),
      );
      const bytes = fs.readFileSync(rt.store.path(screenshot.data.path)),
        metadata = await sharp(bytes).metadata();
      need(
        m.kind === "annotated_screenshot" &&
          m.output_sha256 === sha(bytes) &&
          m.annotations?.length &&
          metadata.format === "png",
        "INVALID_SCREENSHOT",
        "Screenshot and annotation evidence must match.",
      );
      need(
        !m.synthetic || q.fixture_only === true,
        "SYNTHETIC_EVIDENCE",
        "Synthetic images cannot substantiate a real defect.",
      );
      images.push({
        artifact: pair.image,
        path: screenshot.data.path,
        sha256: screenshot.data.sha256,
        manifest: pair.manifest,
      });
    }
  }
  const severity = b.severity ?? 3,
    priority = b.priority ?? 3;
  need(
    [1, 2, 3, 4].includes(severity) && [1, 2, 3, 4].includes(priority),
    "INVALID_BUG",
    "Severity and priority must be 1–4.",
  );
  return { b, evidence, images, severity, priority };
}

function renderBugMarkdown(task, q, { b, images, severity, priority }) {
  const lines = [
    `# ${b.title}`,
    "",
    `- 环境：${task.r.data.context.environment ?? "待确认"}`,
    `- 项目：${q.project}`,
    `- 需求：${q.requirement}`,
    `- 严重程度：${severity}`,
    `- 优先级：${priority}`,
    ...Object.entries(b.fields ?? {}).map(([k, v]) => `- ${k}：${v}`),
    "",
    `账号：${b.account_ref ? "凭据引用 " + b.account_ref : "未使用账号或待确认"}`,
    ...(b.preconditions ? [`前置条件：${b.preconditions}`] : []),
    "",
    "[步骤]",
    ...b.steps.map((s, i) => `${i + 1}、${s}`),
    "",
    "[结果]",
    b.actual,
    ...images.map((i) => `\n![已标注的问题截图](../../../../../${i.path})`),
    "",
    "[期望]",
    b.expected,
    "",
  ];
  return Buffer.from(lines.join("\n"));
}

export async function bugDraft(rt, q) {
  return rt.store.locked(async () => {
    const task = rt.task(q);
    rt.store.requireV3();
    const validated = await validateBugPayload(rt, task, q);
    const { b, evidence, images, severity, priority } = validated;
    const id = slug(q.bug_id);
    need(
      id.length <= 48,
      "INVALID_ID",
      "BUG identifiers may have at most 48 characters.",
    );
    const folder = `${task.prefix}/bugs`,
      ref = `${folder}/${id}.json`;
    need(
      !rt.store.read(ref, true),
      "ALREADY_EXISTS",
      "Use bug.update to revise an existing defect; do not duplicate it.",
    );
    const bytes = renderBugMarkdown(task, q, validated),
      digest = sha(bytes),
      snapshot = `artifacts/${digest}/${id}.md`;
    atomicBytes(rt.store.path(snapshot), bytes, false);
    atomicBytes(rt.store.path(`${folder}/${id}.md`), bytes, false);
    const draftArtifact = `${id}-draft`;
    rt.store.write(
      `${task.prefix}/artifacts/${draftArtifact}.json`,
      {
        kind: "artifact",
        artifact: draftArtifact,
        path: snapshot,
        sha256: digest,
        bytes: bytes.length,
        source: "generated-bug-draft",
        purpose: "BUG draft",
        sensitive: false,
      },
      0,
    );
    const data = {
      kind: "bug",
      bug: id,
      defect_kind: b.kind,
      project: q.project,
      requirement: q.requirement,
      task: q.task,
      title: b.title,
      status: "draft",
      stage: "draft",
      severity,
      priority,
      evidence,
      images,
      fields: b.fields ?? {},
      account_ref: b.account_ref ?? null,
      fixture_only: q.fixture_only === true,
      draft_artifact: draftArtifact,
      snapshot,
      sha256: digest,
      uid: null,
      uploaded_files: [],
      image_verified: false,
      remote: null,
      transitions: [
        { stage: "draft", at: now(), actor: q.actor, note: "Local draft created" },
      ],
    };
    const reqFields = requiredDefectFields(rt, q.project);
    return receipt(ref, rt.store.write(ref, data, 0), {
      markdown: `${folder}/${id}.md`,
      draft_artifact: draftArtifact,
      submitted: false,
      missing_fields: reqFields.filter((k) => !b.fields?.[k]),
    });
  });
}

async function bugUpdate(rt, q) {
  return rt.store.locked(async () => {
    const task = rt.task(q, false);
    rt.store.requireV3();
    const id = slug(q.bug_id);
    const folder = `${task.prefix}/bugs`,
      ref = `${folder}/${id}.json`,
      old = rt.store.read(ref);
    const validated = await validateBugPayload(rt, task, q);
    const { b, evidence, images, severity, priority } = validated;
    const bytes = renderBugMarkdown(task, q, validated),
      digest = sha(bytes),
      nextRev = old.revision + 1,
      snapshot = `artifacts/${digest}/${id}-r${nextRev}.md`;
    atomicBytes(rt.store.path(snapshot), bytes, false);
    atomicBytes(rt.store.path(`${folder}/${id}.md`), bytes);
    const draftArtifact = `${id}-draft-r${nextRev}`;
    rt.store.write(
      `${task.prefix}/artifacts/${draftArtifact}.json`,
      {
        kind: "artifact",
        artifact: draftArtifact,
        path: snapshot,
        sha256: digest,
        bytes: bytes.length,
        source: "generated-bug-draft",
        purpose: `BUG draft revision ${nextRev}`,
        sensitive: false,
      },
      0,
    );
    const data = {
      ...old.data,
      defect_kind: b.kind,
      title: b.title,
      severity,
      priority,
      evidence,
      images,
      fields: b.fields ?? {},
      account_ref: b.account_ref ?? null,
      draft_artifact: draftArtifact,
      snapshot,
      sha256: digest,
      transitions: [
        ...(old.data.transitions ?? []),
        {
          stage: old.data.stage ?? old.data.status ?? "draft",
          at: now(),
          actor: q.actor,
          note: text(q.note ?? "Draft updated", "note", 500),
        },
      ],
    };
    const reqFields = requiredDefectFields(rt, q.project);
    return receipt(ref, rt.store.write(ref, data, q.expected_revision), {
      markdown: `${folder}/${id}.md`,
      draft_artifact: draftArtifact,
      submitted: Boolean(data.remote?.id),
      missing_fields: reqFields.filter((k) => !b.fields?.[k]),
    });
  });
}

function bugList(rt, q) {
  const scope = q.scope ?? "requirement";
  need(
    ["requirement", "project"].includes(scope),
    "INVALID_INPUT",
    "Bug list scope must be requirement or project.",
  );
  const project = slug(q.project);
  const reqFields = requiredDefectFields(rt, project);
  const pattern =
    scope === "project"
      ? `projects/${project}/requirements/*/bugs/*.json`
      : `${base(q)}/bugs/*.json`;
  if (scope === "requirement") rt.req(q);
  const items = rt.store
    .refs(pattern)
    .map((ref) => {
      const r = rt.store.read(ref);
      const d = r.data;
      return {
        path: ref,
        revision: r.revision,
        bug: d.bug,
        project: d.project,
        requirement: d.requirement,
        title: d.title,
        status: d.status,
        stage: d.stage ?? d.status,
        severity: d.severity,
        priority: d.priority,
        remote_id: d.remote?.id ?? null,
        remote_url: d.remote?.url ?? null,
        image_verified: Boolean(d.image_verified),
        draft_artifact: d.draft_artifact ?? `${d.bug}-draft`,
        missing_fields: reqFields.filter((k) => !d.fields?.[k]),
      };
    })
    .filter(
      (b) =>
        (!q.status || b.status === q.status) &&
        (!q.stage || b.stage === q.stage),
    );
  return { scope, ...page(items, q) };
}

async function bugTransition(rt, q) {
  return rt.store.locked(() => {
    rt.store.ready();
    rt.store.requireV3();
    const { prefix, r: req } = rt.req(q);
    if (q.task) rt.task(q, false);
    else rt.coordinator(q, req);
    const id = slug(q.bug_id),
      ref = `${prefix}/bugs/${id}.json`,
      old = rt.store.read(ref),
      stage = q.stage;
    need(BUG_STAGES.includes(stage), "INVALID_STATE", "Invalid bug stage.");
    rejectPlainSecrets(q);

    const d = structuredClone(old.data);
    let entryNote = text(q.note ?? `Transition to ${stage}`, "note", 1000);
    if (stage === "uid_acquired") {
      d.uid = text(q.uid, "uid", 128);
      d.stage = "uid_acquired";
    } else if (stage === "files_uploaded") {
      need(
        Array.isArray(q.uploaded_files) && q.uploaded_files.length > 0,
        "INVALID_INPUT",
        "uploaded_files list is required.",
      );
      rt.pins(prefix, q.evidence ?? []);
      need(
        (q.evidence ?? []).length > 0,
        "EVIDENCE_REQUIRED",
        "Upload receipt evidence is required.",
      );
      d.uploaded_files = q.uploaded_files;
      d.stage = "files_uploaded";
    } else if (stage === "submitted") {
      need(
        object(q.remote) && text(String(q.remote.id ?? ""), "remote.id", 128),
        "INVALID_INPUT",
        "remote.id is required when recording submission.",
      );
      need(
        q.readback_artifact,
        "READBACK_REQUIRED",
        "Read back the created remote defect before marking submitted.",
      );
      rt.artifact(prefix, q.readback_artifact);
      d.remote = {
        ...(d.remote ?? {}),
        ...q.remote,
        id: String(q.remote.id),
        submitted_readback: q.readback_artifact,
      };
      d.status = "submitted";
      d.stage = "submitted";
    } else if (stage === "fields_patched") {
      need(
        d.remote?.id,
        "INVALID_STATE",
        "Submit the defect before patching fields.",
      );
      need(
        object(q.patched_fields) && Object.keys(q.patched_fields).length > 0,
        "INVALID_INPUT",
        "patched_fields object is required.",
      );
      need(
        q.readback_artifact,
        "READBACK_REQUIRED",
        "Read back the patched remote defect.",
      );
      rt.artifact(prefix, q.readback_artifact);
      d.fields = { ...(d.fields ?? {}), ...q.patched_fields };
      d.remote = { ...d.remote, patch_readback: q.readback_artifact };
      d.stage = "fields_patched";
    } else if (stage === "image_verified") {
      need(
        q.image_verified === true && q.readback_artifact,
        "READBACK_REQUIRED",
        "Cache-busted binary image readback evidence is required.",
      );
      rt.artifact(prefix, q.readback_artifact);
      d.image_verified = true;
      d.remote = {
        ...(d.remote ?? {}),
        image_readback: q.readback_artifact,
      };
      d.stage = "image_verified";
    } else if (stage === "retested") {
      need(
        ["passed", "failed", "partial"].includes(q.retest_result),
        "INVALID_STATE",
        "retest_result must be passed, failed, or partial.",
      );
      const pins = rt.pins(prefix, q.evidence ?? []);
      need(pins.length > 0, "EVIDENCE_REQUIRED", "Retest evidence required.");
      d.retest = {
        result: q.retest_result,
        evidence: pins,
        at: now(),
        note: entryNote,
      };
      d.stage = "retested";
    } else if (stage === "closed") {
      need(
        q.authorized === true,
        "AUTHORIZATION_REQUIRED",
        "Closing a remote defect requires explicit authorization.",
      );
      need(
        q.readback_artifact,
        "READBACK_REQUIRED",
        "Read back the closed defect state.",
      );
      rt.artifact(prefix, q.readback_artifact);
      const retestPins = rt.pins(prefix, q.retest_evidence ?? []);
      need(
        retestPins.length > 0 ||
          (typeof q.user_verified_basis === "string" &&
            q.user_verified_basis.trim()),
        "EVIDENCE_REQUIRED",
        "Closing requires retest_evidence or explicit user_verified_basis.",
      );
      d.status = "closed";
      d.stage = "closed";
      d.remote = {
        ...(d.remote ?? {}),
        close_readback: q.readback_artifact,
        closed_at: now(),
      };
    } else if (stage === "reopened") {
      need(
        q.readback_artifact,
        "READBACK_REQUIRED",
        "Read back the reopened defect state.",
      );
      rt.artifact(prefix, q.readback_artifact);
      entryNote = text(q.basis, "basis", 1000);
      d.status = "reopened";
      d.stage = "reopened";
      d.remote = { ...(d.remote ?? {}), reopen_readback: q.readback_artifact };
    } else if (stage === "withdrawn") {
      entryNote = text(q.basis, "basis", 1000);
      d.status = "withdrawn";
      d.stage = "withdrawn";
      d.withdrawn_basis = entryNote;
    } else {
      d.stage = "draft";
    }

    d.transitions = [
      ...(d.transitions ?? []),
      { stage, at: now(), actor: q.actor, note: entryNote },
    ];
    return receipt(ref, rt.store.write(ref, d, q.expected_revision), {
      status: d.status,
      stage: d.stage,
      remote: d.remote,
      image_verified: Boolean(d.image_verified),
      external_action_executed: false,
    });
  });
}

export async function bugAction(rt, q) {
  if (q.action === "bug.list") {
    rt.store.ready();
    return bugList(rt, q);
  }
  if (q.action === "bug.draft") {
    rt.store.ready(true);
    return bugDraft(rt, q);
  }
  if (q.action === "bug.update") {
    rt.store.ready();
    return bugUpdate(rt, q);
  }
  return bugTransition(rt, q);
}
