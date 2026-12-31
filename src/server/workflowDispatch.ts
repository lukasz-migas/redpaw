import { parseDocument } from "yaml";
import { WORKFLOW_INPUT_TYPES, type WorkflowInput } from "../shared/workflowDispatch.ts";
import { Refusal } from "./history.ts";

function unreadable(): never {
  throw new Refusal("Redpaw could not read the workflow's input definitions. Open Actions on GitHub to run it.");
}

function readWorkflow(text: string): unknown {
  try {
    const document = parseDocument(text, { stringKeys: true });
    if (!document.errors.length && !document.warnings.length) return document.toJS({ mapAsMap: true });
  } catch {
    // toJS can refuse a missing alias or one that exceeds the expansion limit.
  }
  return unreadable();
}

function mapping(value: unknown): Map<string, unknown> {
  if (value == null) return new Map();
  if (value instanceof Map) return value;
  return unreadable();
}

function scalarText(value: unknown): string | null {
  if (value == null) return null;
  if (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  ) {
    return String(value);
  }
  return unreadable();
}

/** Read and validate the input definitions of the workflow_dispatch event in a YAML workflow. */
export function parseDispatchInputs(text: string): WorkflowInput[] | null {
  const on = mapping(readWorkflow(text)).get("on");
  if (typeof on === "string") return on === "workflow_dispatch" ? [] : null;
  if (Array.isArray(on)) return on.includes("workflow_dispatch") ? [] : null;
  const events = mapping(on);
  if (!events.has("workflow_dispatch")) return null;
  const inputs = mapping(mapping(events.get("workflow_dispatch")).get("inputs"));
  if (inputs.size > 25) unreadable();

  return [...inputs].map(([name, definition]): WorkflowInput => {
    const fields = mapping(definition);
    const typeName = fields.get("type") ?? "string";
    const type = WORKFLOW_INPUT_TYPES.find((candidate) => candidate === typeName);
    const required = scalarText(fields.get("required"))?.toLowerCase() ?? "false";
    const choices = fields.get("options") ?? [];
    if (!name || !type || (required !== "true" && required !== "false") || !Array.isArray(choices)) unreadable();
    const options = choices.map((choice) => scalarText(choice) ?? unreadable());
    if (type === "choice" && (!options.length || options.includes("") || new Set(options).size !== options.length)) {
      unreadable();
    }
    return {
      name,
      type,
      description: scalarText(fields.get("description")) ?? "",
      required: required === "true",
      defaultValue: scalarText(fields.get("default")),
      options,
    };
  });
}
