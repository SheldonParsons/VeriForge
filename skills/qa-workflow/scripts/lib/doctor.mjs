import fs from "node:fs";
import path from "node:path";
import { sha } from "./store.mjs";

export function workspaceDoctor(rt) {
  const issues = [];
  const warnings = [];
  const lockDir = rt.store.path(".qa/write.lock");
  const locked = fs.existsSync(lockDir);
  if (locked)
    issues.push({
      code: "WORKSPACE_LOCKED",
      note: "Active or stale write lock present; inspect owner before recovery.",
    });

  const ws = rt.store.read("workspace.json");
  const recovery = rt.store.read(".qa/recovery.json", true);
  const recoveryPending = Boolean(recovery && !recovery.data.reviewed);
  if (recoveryPending)
    issues.push({
      code: "RECOVERY_REVIEW_REQUIRED",
      note: "Restored workspace awaits restore.activate review.",
    });

  const heldResources = rt.store
    .refs(".qa/resources/*.json")
    .map((ref) => ({ ref, data: rt.store.read(ref).data }))
    .filter((r) => r.data.holder);

  const browserProfiles = rt.store
    .refs(".qa/browser-profiles/*.json")
    .map((ref) => {
      const d = rt.store.read(ref).data;
      return {
        profile: d.profile,
        status: d.status,
        owner: d.owner,
        exists_on_disk: Boolean(d.user_data_dir && fs.existsSync(d.user_data_dir)),
      };
    });
  const activeProfiles = browserProfiles.filter((p) => p.status === "active");
  if (activeProfiles.length)
    warnings.push({
      code: "ACTIVE_BROWSER_PROFILES",
      count: activeProfiles.length,
      profiles: activeProfiles.map((p) => p.profile),
    });

  const unresolvedActions = [];
  for (const ref of [
    ...rt.store.refs("projects/*/requirements/*/actions/*.json"),
    ...rt.store.refs("projects/*/requirements/*/operations/*.json"),
  ]) {
    const r = rt.store.read(ref);
    if (["dispatched", "unknown", "waiting_user"].includes(r.data.status))
      unresolvedActions.push({
        path: ref,
        operation: r.data.operation,
        status: r.data.status,
        resource: r.data.resource,
      });
  }
  if (unresolvedActions.length)
    issues.push({
      code: "UNRESOLVED_ACTIONS",
      count: unresolvedActions.length,
    });

  let pendingSync = 0,
    totalCases = 0;
  for (const ref of rt.store.refs("projects/*/requirements/*/runs/*/*.json")) {
    const r = rt.store.read(ref);
    totalCases++;
    if (r.data.sync !== "confirmed") pendingSync++;
  }
  if (pendingSync > 0)
    warnings.push({ code: "PENDING_CARRIER_SYNC", count: pendingSync });

  let snapshotMissing = 0,
    snapshotDrifted = 0,
    provenanceSourceMissing = 0,
    totalArtifacts = 0;
  for (const ref of rt.store.refs("projects/*/requirements/*/artifacts/*.json")) {
    const r = rt.store.read(ref);
    totalArtifacts++;
    const snapAbs = rt.store.path(r.data.path);
    if (!fs.existsSync(snapAbs)) {
      snapshotMissing++;
      issues.push({
        code: "SNAPSHOT_MISSING",
        artifact: r.data.artifact,
        path: r.data.path,
      });
    } else if (sha(fs.readFileSync(snapAbs)) !== r.data.sha256) {
      snapshotDrifted++;
      issues.push({
        code: "SNAPSHOT_DRIFT",
        artifact: r.data.artifact,
        path: r.data.path,
      });
    }
    if (
      r.data.source &&
      path.isAbsolute(r.data.source) &&
      !fs.existsSync(r.data.source)
    )
      provenanceSourceMissing++;
  }
  if (provenanceSourceMissing > 0)
    warnings.push({
      code: "PROVENANCE_SOURCE_UNAVAILABLE",
      count: provenanceSourceMissing,
      note: "Original source paths are missing (common after cross-machine restore); managed immutable snapshots remain authoritative.",
    });

  let openFollowups = 0,
    activeSamples = 0,
    readonlyProtectedSamples = 0;
  for (const ref of rt.store.refs("projects/*/requirements/*/followups/*.json")) {
    const s = rt.store.read(ref).data.status;
    if (["open", "waiting"].includes(s)) openFollowups++;
  }
  for (const ref of rt.store.refs("projects/*/requirements/*/samples/*.json")) {
    const d = rt.store.read(ref).data;
    if (d.cleanup_status === "active") activeSamples++;
    if (d.readonly_protected) readonlyProtectedSamples++;
  }

  return {
    healthy: issues.length === 0,
    workspace_id: ws.data.id,
    runtime_schema: ws.data.runtime_schema ?? 1,
    summary: {
      locked,
      recovery_review_required: recoveryPending,
      unresolved_actions: unresolvedActions.length,
      held_resources: heldResources.length,
      active_browser_profiles: activeProfiles.length,
      total_cases_recorded: totalCases,
      pending_carrier_sync: pendingSync,
      total_artifacts: totalArtifacts,
      snapshot_missing: snapshotMissing,
      snapshot_drifted: snapshotDrifted,
      provenance_source_unavailable: provenanceSourceMissing,
      open_followups: openFollowups,
      active_samples: activeSamples,
      readonly_protected_samples: readonlyProtectedSamples,
    },
    unresolved_actions: unresolvedActions.slice(0, 20),
    held_resources: heldResources.slice(0, 20),
    issues,
    warnings,
    external_action_executed: false,
  };
}
