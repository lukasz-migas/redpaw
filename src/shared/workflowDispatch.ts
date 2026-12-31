export const WORKFLOW_INPUT_TYPES = ["string", "boolean", "choice", "number", "environment"] as const;

/** One input declared by a manually triggered workflow. Values are sent to GitHub as strings. */
export interface WorkflowInput {
  name: string;
  type: (typeof WORKFLOW_INPUT_TYPES)[number];
  description: string;
  required: boolean;
  defaultValue: string | null;
  /** Allowed values for choices and repository environments. */
  options: string[];
}

/** Workflow inputs from the selected ref and the Git blob that defined them. */
export interface WorkflowDispatchPlan {
  name: string;
  sha: string;
  inputs: WorkflowInput[];
}

/** A dispatch GitHub accepted. The run ID can be absent on an empty response. */
export interface WorkflowDispatchResult {
  runId: number | null;
}

/** The first validation problem with the provided inputs, if any. */
export function workflowInputProblem(declared: WorkflowInput[], inputs: Record<string, string>): string | null {
  const unknown = Object.keys(inputs).find((name) => !declared.some((input) => input.name === name));
  if (unknown !== undefined) return `This workflow does not declare the input "${unknown}".`;
  for (const { name, type, required, defaultValue, options } of declared) {
    const value = Object.hasOwn(inputs, name) ? inputs[name] : undefined;
    if (required && (value ?? defaultValue ?? "") === "") return `Fill in "${name}".`;
    if (value === undefined) continue;
    if (type === "boolean" && value !== "true" && value !== "false") return `Choose true or false for "${name}".`;
    if (
      type === "number" &&
      (!/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value)))
    ) {
      return `Enter a number for "${name}".`;
    }
    if ((type === "choice" || type === "environment") && !options.includes(value)) {
      return `Select an available value for "${name}".`;
    }
  }
  return null;
}
