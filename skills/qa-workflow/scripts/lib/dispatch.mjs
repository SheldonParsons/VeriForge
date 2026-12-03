import { Runtime } from "./runtime.mjs";
import { Fault, need } from "./errors.mjs";
import { Vault, rejectPlainSecrets } from "./vault.mjs";
import { CONTEXT_ACTIONS, contextAction } from "./context.mjs";
import { ACTIONS, actionCommand } from "./actions.mjs";
import { httpExecute } from "./http.mjs";
import { annotate } from "./annotate.mjs";
import { MODULE_ACTIONS, moduleAction } from "./modules.mjs";
import { SAMPLE_ACTIONS, sampleAction } from "./samples.mjs";
import { SESSION_ACTIONS, sessionAction } from "./session.mjs";
import { PROTOTYPE_ACTIONS, extractPrototype, inspectFile } from "./prototype.mjs";
import { workspaceDoctor } from "./doctor.mjs";
import { auditDelivery } from "./audit.mjs";
import { BUG_ACTIONS, bugAction } from "./bugs.mjs";

export async function dispatch(workspace, q) {
  if (q.action === "screenshot.annotate") return annotate(q);
  if (PROTOTYPE_ACTIONS.has(q.action)) {
    rejectPlainSecrets(q);
    return q.action === "prototype.extract"
      ? extractPrototype(q)
      : inspectFile(q);
  }
  need(workspace, "WORKSPACE_REQUIRED", "Select a workspace.");
  const rt = new Runtime(workspace);
  if (q.action === "workspace.doctor") {
    rt.store.ready();
    return workspaceDoctor(rt);
  }
  if (q.action.startsWith("secret.")) {
    rt.store.ready();
    rt.maintainer(q);
    const vault = new Vault(workspace);
    if (q.action === "secret.put") {
      need(
        q.scope?.workspace_id === rt.store.read("workspace.json").data.id,
        "CREDENTIAL_SCOPE",
        "Credential belongs to another workspace.",
      );
      return vault.put(q);
    }
    if (q.action === "secret.list")
      return {
        items: vault
          .list()
          .filter(
            (x) =>
              x.scope.workspace_id === rt.store.read("workspace.json").data.id,
          ),
        values_exposed: false,
      };
    if (q.action === "secret.status") {
      const status = vault.status(q.ref);
      need(
        !status.configured ||
          status.scope.workspace_id === rt.store.read("workspace.json").data.id,
        "CREDENTIAL_SCOPE",
        "Credential belongs to another workspace.",
      );
      return status;
    }
    throw new Fault(
      "UNKNOWN_ACTION",
      "Secret values are not exposed by the CLI.",
    );
  }
  if (q.action === "auth.session.acquire") return sessionAction(rt, q);
  const publicRequest = { ...q };
  if (q.action === "action.record") delete publicRequest.tool_result;
  rejectPlainSecrets(publicRequest);
  if (SESSION_ACTIONS.has(q.action)) return sessionAction(rt, q);
  if (q.action === "delivery.audit") return auditDelivery(rt, q);
  if (BUG_ACTIONS.has(q.action)) return bugAction(rt, q);
  if (MODULE_ACTIONS.has(q.action)) return moduleAction(rt, q);
  if (SAMPLE_ACTIONS.has(q.action)) return sampleAction(rt, q);
  if (CONTEXT_ACTIONS.has(q.action)) return contextAction(rt, q);
  if (ACTIONS.has(q.action)) return actionCommand(rt, q);
  if (q.action === "http.execute") return httpExecute(rt, q);
  if (q.action.startsWith("backup.")) {
    const b = await import("./archive.mjs");
    if (q.action === "backup.create") return b.createBackup(workspace, q);
    if (q.action === "backup.verify") {
      const { manifest: m } = b.verifyBackup(q.archive);
      return {
        verified: true,
        files: m.entries.length,
        backup_time: m.created_at,
        complete_for_registered_snapshots: m.complete_for_registered_snapshots,
        exclusions: m.exclusions,
      };
    }
    if (q.action === "backup.restore")
      return b.restoreBackup(q.archive, q.destination);
  }
  return rt.dispatch(q);
}
