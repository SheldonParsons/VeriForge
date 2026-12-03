import { need, object, text, slug, receipt } from "./store.mjs";
import { page } from "./runtime.mjs";
import { actionCommand } from "./actions.mjs";
import { rejectPlainSecrets } from "./vault.mjs";

export const MODULE_ACTIONS = new Set([
  "ui.module.register",
  "ui.module.read",
  "ui.module.list",
  "ui.plan",
]);

const moduleRef = (q) =>
  `projects/${slug(q.project)}/ui/${slug(q.module)}.json`;

function scopeEnvironments(scope) {
  const list = Array.isArray(scope.environments)
    ? scope.environments
    : scope.environment
      ? [scope.environment]
      : [];
  return [...new Set(list.filter((x) => typeof x === "string" && x.trim()))];
}

function scopeRoles(scope) {
  const list = Array.isArray(scope.roles)
    ? scope.roles
    : scope.role
      ? [scope.role]
      : [];
  return [...new Set(list.filter((x) => typeof x === "string" && x.trim()))];
}

function substitute(v, params) {
  if (typeof v === "string") {
    const exact = v.match(/^\$\{([a-zA-Z0-9_]+)\}$/);
    if (exact) {
      need(
        Object.hasOwn(params, exact[1]),
        "MISSING_PARAMETER",
        "Missing UI module parameter.",
      );
      return params[exact[1]];
    }
    if (v.includes("${")) {
      return v.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, key) => {
        need(
          Object.hasOwn(params, key),
          "MISSING_PARAMETER",
          "Missing UI module parameter.",
        );
        const val = params[key];
        need(
          ["string", "number", "boolean"].includes(typeof val),
          "INVALID_INPUT",
          "Inline template parameter must be a scalar value.",
        );
        return String(val);
      });
    }
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => substitute(x, params));
  if (object(v))
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, substitute(x, params)]),
    );
  return v;
}

export async function moduleAction(rt, q) {
  rt.store.ready();
  if (q.action === "ui.module.read") return rt.store.read(moduleRef(q));

  if (q.action === "ui.module.list") {
    const project = slug(q.project);
    rt.store.read(`projects/${project}/project.json`);
    const items = rt.store
      .refs(`projects/${project}/ui/*.json`)
      .map((ref) => {
        const r = rt.store.read(ref);
        const d = r.data.definition;
        const envs = scopeEnvironments(d.scope);
        const roles = scopeRoles(d.scope);
        const hasWrite = d.steps.some((s) => s.effect === "write");
        return {
          path: ref,
          revision: r.revision,
          module: r.data.module,
          purpose: d.purpose ?? r.data.basis,
          status: d.status,
          system: d.scope.system,
          environments: envs,
          roles,
          step_count: d.steps.length,
          has_write_effect: hasWrite,
          source_requirement: r.data.source_requirement ?? null,
        };
      })
      .filter(
        (m) =>
          (!q.system || m.system === q.system) &&
          (!q.environment || m.environments.includes(q.environment)) &&
          (!q.role || m.roles.includes(q.role)) &&
          (!q.status || m.status === q.status) &&
          (!q.readonly_only || !m.has_write_effect),
      );
    return page(items, q);
  }

  if (q.action === "ui.module.register")
    return rt.store.locked(() => {
      rt.scoped(q);
      const definition = q.definition;
      need(
        object(definition) &&
          object(definition.scope) &&
          Array.isArray(definition.steps) &&
          definition.steps.length,
        "INVALID_MODULE",
        "Scoped steps required.",
      );
      const scope = definition.scope;
      const envs = scopeEnvironments(scope),
        roles = scopeRoles(scope);
      need(
        scope.project === q.project &&
          envs.length > 0 &&
          roles.length > 0 &&
          scope.system,
        "MODULE_SCOPE",
        "Project, system, environment(s) and role(s) are required.",
      );
      rt.systems([{ project: q.project, system: scope.system }]);
      need(
        ["candidate", "verified", "stale"].includes(definition.status),
        "INVALID_MODULE",
        "Invalid module state.",
      );
      need(
        definition.headless !== false,
        "VISIBLE_NOT_DEFAULT",
        "Reusable modules default to headless.",
      );
      for (const step of definition.steps) {
        need(
          step.tool &&
            object(step.arguments) &&
            ["read", "write"].includes(step.effect),
          "INVALID_MODULE",
          "Each step needs an observed host tool, arguments and effect.",
        );
        text(step.check, "check");
      }
      rejectPlainSecrets(definition);
      const proof = rt.pins(rt.req(q).prefix, q.evidence ?? []);
      need(
        definition.status !== "verified" || proof.length,
        "EVIDENCE_REQUIRED",
        "Verified modules need real observed evidence.",
      );
      const hasWrite = definition.steps.some((s) => s.effect === "write");
      const ref = moduleRef(q);
      return receipt(
        ref,
        rt.store.write(
          ref,
          {
            kind: "ui_module",
            module: q.module,
            definition,
            evidence: proof,
            source_requirement: q.requirement,
            basis: text(q.basis, "basis"),
          },
          q.expected_revision,
        ),
        hasWrite
          ? {
              guidance:
                "Prefer reusable UI modules for high-frequency read-only queries and detail checks; keep volatile write forms in task-level lightweight steps.",
            }
          : {},
      );
    });

  const task = rt.task(q),
    module = rt.store.read(moduleRef(q)),
    d = module.data.definition,
    c = task.r.data.context;
  need(
    d.status === "verified",
    "MODULE_UNVERIFIED",
    "Capture the real page before reusing this module.",
  );
  const envs = scopeEnvironments(d.scope),
    roles = scopeRoles(d.scope);
  need(
    d.scope.project === q.project &&
      envs.includes(c.environment) &&
      roles.some((role) => c.roles?.includes(role)) &&
      c.systems?.some(
        (x) => x.project === q.project && x.system === d.scope.system,
      ),
    "MODULE_SCOPE",
    "Reuse requires a verified matching project, system, environment and role.",
  );
  need(
    q.page_verified === true && q.page_evidence,
    "PAGE_CHECK_REQUIRED",
    "Verify the current page identity before planning.",
  );
  rt.artifact(task.prefix, q.page_evidence);
  const steps = substitute(d.steps, q.parameters ?? {});
  rejectPlainSecrets(steps);
  const resourceRole =
    q.role && roles.includes(q.role)
      ? q.role
      : roles.find((r) => c.roles?.includes(r)) ?? roles[0];
  return actionCommand(rt, {
    ...q,
    action: "action.prepare",
    provider: "ui",
    effect: steps.some((x) => x.effect === "write") ? "write" : "read",
    resource:
      q.resource ??
      `ui:${q.project}:${d.scope.system}:${c.environment}:${resourceRole}`,
    payload: {
      headless: q.visible === true ? false : true,
      steps,
      module: q.module,
      visible_basis:
        q.visible === true ? text(q.visible_basis, "visible_basis") : null,
      stop_on_unexpected_page: true,
      case_assertions_separate: true,
    },
    binding_pin: {
      ref: moduleRef(q),
      revision: module.revision,
      sha256: module.sha256,
    },
  });
}
