import { createHash } from "node:crypto";
import {
  validateAutomationWorkflowDefinition,
  type AutomationWorkflowDefinition,
  type AutomationWorkflowNode,
} from "../domain/automation-workflow";

export class WorkflowMigrationError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
export type SourceStep = {
  id: string;
  type: string;
  config: Record<string, unknown>;
  next?: string;
  yes?: string;
  no?: string;
};
export type SourceCase = { name: string; channel: string; expected: string[] };
export type SourceWorkflow = {
  id: string;
  name: string;
  revision: string;
  status: "active" | "draft";
  steps: SourceStep[];
  cases: SourceCase[];
};
export type SourceBundle = {
  schemaVersion: 1;
  kind: "qa";
  locationId: string;
  locationName: string;
  workflows: SourceWorkflow[];
};
export const fingerprint = (value: unknown): string =>
  createHash("sha256").update(stable(value)).digest("hex");

function stable(value: unknown): string {
  return JSON.stringify(
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, JSON.parse(stable(v))]),
        )
      : Array.isArray(value)
        ? value.map((v) => JSON.parse(stable(v)))
        : value,
  );
}

export function sourceBundle(value: unknown): SourceBundle {
  const b = value as SourceBundle;
  if (
    !b ||
    b.schemaVersion !== 1 ||
    b.kind !== "qa" ||
    typeof b.locationId !== "string" ||
    !/^qa-[a-z0-9:-]{1,120}$/i.test(b.locationId) ||
    typeof b.locationName !== "string" ||
    b.locationName.length > 160 ||
    !Array.isArray(b.workflows) ||
    !b.workflows.length ||
    b.workflows.length > 20 ||
    JSON.stringify(b).length > 400000
  )
    throw new WorkflowMigrationError(
      "Carga un inventario QA normalizado válido. El inventario real sigue pendiente.",
    );
  const ids = new Set<string>();
  for (const w of b.workflows) {
    if (
      !w ||
      typeof w.id !== "string" ||
      !/^[-a-z0-9:]{1,100}$/i.test(w.id) ||
      ids.has(w.id) ||
      typeof w.name !== "string" ||
      !w.name.trim() ||
      w.name.length > 110 ||
      typeof w.revision !== "string" ||
      !w.revision.trim() ||
      w.revision.length > 80 ||
      !["active", "draft"].includes(w.status) ||
      !Array.isArray(w.steps) ||
      !w.steps.length ||
      w.steps.length > 60 ||
      !Array.isArray(w.cases) ||
      w.cases.length > 20
    )
      throw new WorkflowMigrationError("Revisa los workflows, revisiones y casos del inventario.");
    ids.add(w.id);
    const steps = new Set<string>();
    for (const s of w.steps) {
      if (
        !s ||
        typeof s.id !== "string" ||
        !/^[-a-z0-9]{1,60}$/i.test(s.id) ||
        steps.has(s.id) ||
        typeof s.type !== "string" ||
        s.type.length > 80 ||
        !s.config ||
        typeof s.config !== "object" ||
        Array.isArray(s.config) ||
        [s.next, s.yes, s.no].some(
          (x) => x !== undefined && (typeof x !== "string" || x.length > 60),
        )
      )
        throw new WorkflowMigrationError("Hay un paso inválido o repetido.");
      steps.add(s.id);
    }
    for (const c of w.cases)
      if (
        !c ||
        typeof c.name !== "string" ||
        !c.name.trim() ||
        c.name.length > 120 ||
        !["whatsapp", "messenger", "instagram"].includes(c.channel) ||
        !Array.isArray(c.expected) ||
        c.expected.length > 60 ||
        c.expected.some((x) => typeof x !== "string" || !steps.has(x))
      )
        throw new WorkflowMigrationError("Los casos QA deben indicar canal y pasos esperados.");
  }
  return b;
}

function uuid(seed: string) {
  const h = fingerprint(seed);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
const mapping: Record<string, string> = {
  "message.received": "trigger.event",
  "channel.equals": "condition.if",
  "assign.round_robin": "conversation.assign_round_robin",
  "task.create": "task.create",
  "wait.seconds": "flow.wait",
  end: "flow.end",
};

export function compileWorkflow(location: string, w: SourceWorkflow) {
  const issues: string[] = [];
  const id = (s: string) => uuid(location + ":" + w.id + ":" + s);
  const nodes = w.steps.map((s, index) => {
    const type = mapping[s.type];
    if (!type) issues.push(`Paso no compatible: ${s.type}`);
    const config =
      s.type === "message.received"
        ? { eventType: "message.received" }
        : s.type === "channel.equals"
          ? { field: "message.channel", operator: "equals", value: s.config.channel }
          : s.type === "assign.round_robin"
            ? {
                advisorIds: Array.isArray(s.config.advisorIds)
                  ? [...s.config.advisorIds]
                  : s.config.advisorIds,
              }
            : s.type === "task.create"
              ? {
                  title: s.config.title,
                  description: s.config.description ?? "",
                  assignedUserId: s.config.assignedUserId ?? null,
                  dueInHours: s.config.dueInHours,
                }
              : s.type === "wait.seconds"
                ? { durationSeconds: s.config.seconds }
                : { outcome: "complete" };
    return {
      id: id(s.id),
      type: type ?? "unsupported",
      position: { x: 80 + (index % 3) * 320, y: 80 + Math.floor(index / 3) * 200 },
      config,
    };
  });
  const edges = w.steps.flatMap((s) =>
    [
      ["next", s.next],
      ["true", s.yes],
      ["false", s.no],
    ].flatMap(([port, target]) =>
      target
        ? [
            {
              id: uuid(id(s.id) + ":" + port + ":" + target),
              source: id(s.id),
              sourcePort: port,
              target: id(target),
              targetPort: "in",
            },
          ]
        : [],
    ),
  );
  const definition = {
    schemaVersion: 1,
    name: w.name,
    nodes,
    edges,
  } as AutomationWorkflowDefinition;
  if (!issues.length)
    issues.push(...validateAutomationWorkflowDefinition(definition).map((x) => x.message));
  if (w.steps.filter((s) => s.type === "message.received").length !== 1)
    issues.push("Se requiere un único disparador de mensaje entrante.");
  return {
    definition,
    issues: [...new Set(issues)],
    nodeIds: Object.fromEntries(w.steps.map((s) => [s.id, id(s.id)])),
  };
}

export function verifyParity(
  location: string,
  source: SourceWorkflow,
  definition: AutomationWorkflowDefinition,
) {
  const compiled = compileWorkflow(location, source);
  const issues = [
    ...compiled.issues,
    ...validateAutomationWorkflowDefinition(definition).map((x) => x.message),
  ];
  if (issues.length)
    return {
      passed: false,
      issues,
      cases: [],
      definitionChecksum: "",
      externalEffects: 0,
      mode: "simulation_only",
    };
  // Position changes are editorial. All executable configuration and edges must match the reviewed source.
  const semantics = (d: AutomationWorkflowDefinition) => ({
    nodes: d.nodes
      .map(({ id, type, config }) => ({ id, type, config }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    edges: d.edges
      .map(({ source, sourcePort, target, targetPort }) => ({
        source,
        sourcePort,
        target,
        targetPort,
      }))
      .sort((a, b) => (a.source + a.sourcePort).localeCompare(b.source + b.sourcePort)),
  });
  if (fingerprint(semantics(compiled.definition)) !== fingerprint(semantics(definition)))
    issues.push(
      "El borrador cambió las condiciones o acciones del origen. Revisa la correspondencia antes de activar.",
    );
  const cases = source.cases.map((c) => {
    const path: string[] = [];
    let node: AutomationWorkflowNode | undefined = definition.nodes.find(
      (n) => n.type === "trigger.event",
    );
    const seen = new Set<string>();
    while (node && !seen.has(node.id) && path.length <= 60) {
      seen.add(node.id);
      const sourceId =
        Object.entries(compiled.nodeIds).find(([, v]) => v === node!.id)?.[0] ?? node.id;
      path.push(sourceId);
      if (node.type === "flow.end") break;
      const port: "next" | "true" | "false" =
        node.type === "condition.if"
          ? String(("value" in node.config ? node.config.value : "") ?? "").toLowerCase() ===
            c.channel
            ? "true"
            : "false"
          : "next";
      const target: string | undefined = definition.edges.find(
        (e) => e.source === node!.id && e.sourcePort === port,
      )?.target;
      node = definition.nodes.find((n) => n.id === target);
    }
    return {
      name: c.name,
      channel: c.channel,
      expected: c.expected,
      actual: path,
      passed: JSON.stringify(path) === JSON.stringify(c.expected),
    };
  });
  if (
    !cases.length ||
    !cases.some((c) =>
      c.actual.some((s) =>
        source.steps.some(
          (n) => n.id === s && ["assign.round_robin", "task.create"].includes(n.type),
        ),
      ),
    )
  )
    issues.push("Incluye un caso con acciones para comprobar la equivalencia.");
  if (
    source.steps.some((s) => s.type === "channel.equals") &&
    (!cases.some(
      (c) =>
        c.channel === String(source.steps.find((s) => s.type === "channel.equals")?.config.channel),
    ) ||
      !cases.some(
        (c) =>
          c.channel !==
          String(source.steps.find((s) => s.type === "channel.equals")?.config.channel),
      ))
  )
    issues.push("Incluye casos para las dos ramas de la condición.");
  return {
    passed: !issues.length && cases.every((c) => c.passed),
    issues,
    cases,
    definitionChecksum: fingerprint(semantics(definition)),
    externalEffects: 0,
    mode: "simulation_only",
  };
}

export function qaInventory(
  dealerId: string,
  advisorId: string,
  locationId = `qa-apx-g06:${dealerId}`,
): SourceBundle {
  const workflow = (id: string, name: string, channel: string, wait: boolean): SourceWorkflow => ({
    id,
    name,
    revision: "qa-v1",
    status: "active",
    steps: [
      { id: "trigger", type: "message.received", config: {}, next: "channel" },
      { id: "channel", type: "channel.equals", config: { channel }, yes: "round", no: "other-end" },
      {
        id: "round",
        type: "assign.round_robin",
        config: { advisorIds: [advisorId] },
        next: wait ? "wait" : "task",
      },
      ...(wait ? [{ id: "wait", type: "wait.seconds", config: { seconds: 1 }, next: "task" }] : []),
      {
        id: "task",
        type: "task.create",
        config: {
          title: "APX-G06 QA · seguimiento revisado",
          assignedUserId: advisorId,
          dueInHours: 4,
        },
        next: "end",
      },
      { id: "end", type: "end", config: {} },
      { id: "other-end", type: "end", config: {} },
    ],
    cases: [
      {
        name: "Canal aceptado",
        channel,
        expected: ["trigger", "channel", "round", ...(wait ? ["wait"] : []), "task", "end"],
      },
      {
        name: "Otro canal",
        channel: channel === "whatsapp" ? "messenger" : "whatsapp",
        expected: ["trigger", "channel", "other-end"],
      },
    ],
  });
  return {
    schemaVersion: 1,
    kind: "qa",
    locationId,
    locationName: "APX-G06 QA · origen sintético",
    workflows: [
      workflow("qa-channel-assignment", "APX-G06 QA · asignación por canal", "whatsapp", false),
      workflow("qa-wait-followup", "APX-G06 QA · espera y seguimiento", "messenger", true),
      {
        id: "qa-unsupported",
        name: "APX-G06 QA · acción pendiente",
        revision: "qa-v1",
        status: "active",
        steps: [
          { id: "trigger", type: "message.received", config: {}, next: "external" },
          { id: "external", type: "ghl.external.webhook", config: {}, next: "end" },
          { id: "end", type: "end", config: {} },
        ],
        cases: [],
      },
    ],
  };
}
