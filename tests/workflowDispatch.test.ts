import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseDispatchInputs } from "../src/server/workflowDispatch.ts";
import { workflowInputProblem } from "../src/shared/workflowDispatch.ts";

describe("manual workflow inputs", () => {
  it.each([
    "on: workflow_dispatch",
    '"on": [push, "workflow_dispatch"]',
    "on:\n- push\n- workflow_dispatch # manual",
    "on:\n  workflow_dispatch: {} # manual",
    readFileSync(".github/workflows/ci.yml", "utf8"),
    readFileSync(".github/workflows/pages.yml", "utf8"),
  ])("finds dispatch without inputs", (text) => {
    expect(parseDispatchInputs(text)).toEqual([]);
  });

  it("reads typed inputs with defaults, descriptions and choices", () => {
    const inputs = parseDispatchInputs(`
on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      version:
        description: 'Use the team''s #release tag'
        required: true
      verbose:
        type: boolean
        default: false
      flavor:
        type: choice
        options: [full, "quick, no deploy"]
        default: full
      retries:
        type: number
        default: 0
jobs:
  deploy:
    runs-on: ubuntu-latest
`);
    expect(inputs).toEqual([
      {
        name: "version",
        type: "string",
        description: "Use the team's #release tag",
        required: true,
        defaultValue: null,
        options: [],
      },
      { name: "verbose", type: "boolean", description: "", required: false, defaultValue: "false", options: [] },
      {
        name: "flavor",
        type: "choice",
        description: "",
        required: false,
        defaultValue: "full",
        options: ["full", "quick, no deploy"],
      },
      { name: "retries", type: "number", description: "", required: false, defaultValue: "0", options: [] },
    ]);
    expect(workflowInputProblem(inputs ?? [], { version: "v1", verbose: "false", retries: "0" })).toBeNull();
    expect(workflowInputProblem(inputs ?? [], {})).toContain("version");
    expect(workflowInputProblem(inputs ?? [], { version: "v1", retries: "1e999" })).toContain("retries");
  });

  it("reads block choices indented with their key", () => {
    const inputs = parseDispatchInputs(`
on:
  workflow_dispatch:
    inputs:
      channel:
        type: choice
        options:
        - stable
        - 'release candidate' # available here
`);
    expect(inputs?.[0]?.options).toEqual(["stable", "release candidate"]);
  });

  it("ignores other triggers and mentions of workflow_dispatch outside the trigger", () => {
    expect(parseDispatchInputs("on: push\njobs:\n  workflow_dispatch:\n    runs-on: ubuntu-latest\n")).toBeNull();
  });

  it("reads inline mappings and resolves anchored input definitions", () => {
    const inputs = parseDispatchInputs(`
on:
  workflow_dispatch: { inputs: {
    primary: &mode { type: choice, options: [full, quick], default: full },
    secondary: *mode
    } }
`);
    const field = {
      type: "choice",
      description: "",
      required: false,
      defaultValue: "full",
      options: ["full", "quick"],
    };
    expect(inputs).toEqual([
      { name: "primary", ...field },
      { name: "secondary", ...field },
    ]);
  });

  it("reads folded descriptions and resolves anchored scalar values", () => {
    const inputs = parseDispatchInputs(`
on:
  workflow_dispatch:
    inputs:
      primary:
        description: &destination >-
          Deployment destination,
          such as staging.
        type: string
      secondary:
        description: *destination
        type: string
`);
    expect(inputs?.map(({ description }) => description)).toEqual(
      Array(2).fill("Deployment destination, such as staging."),
    );
  });

  it.each([
    "on: { workflow_dispatch: [",
    "on: { workflow_dispatch: { inputs: *missing } }",
    "on: { workflow_dispatch: { inputs: [] } }",
    "on: { workflow_dispatch: { inputs: { mode: { type: unknown } } } }",
    "on: { workflow_dispatch: { inputs: { mode: { type: choice, options: [ { unsupported: nested } ] } } } }",
  ])("refuses malformed workflow input definitions", (text) => {
    expect(() => parseDispatchInputs(text)).toThrow("could not read the workflow's input definitions");
  });
});
