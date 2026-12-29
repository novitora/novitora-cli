// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect } from "vitest";

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
export const SCHEMA = read("../output.schema.json");
/** The form as it first went out. Programs are built on it, so this file stays as it is. */
export const FIRST = read("./output.schema.1.3.json");

const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true });
ajv.addSchema(SCHEMA, "output");

const FORMS: Record<string, string> = {
  run: "results",
  convert: "results",
  "jobs wait": "results",
  "jobs list": "jobs",
  "jobs get": "job",
  "jobs cancel": "job",
  "jobs delete": "deleted",
  account: "account",
  whoami: "whoami",
  doctor: "report",
  formats: "formats",
};

/** Holds what a line with `--json` has printed against the schema, whatever the line was and however it ended. */
export const holdToSchema = (args: string[], out: string): void => {
  const end = args.indexOf("--");
  if (!(end < 0 ? args : args.slice(0, end)).includes("--json")) return;
  const [command = "", second = ""] = args;
  const form =
    command === "tools"
      ? second.startsWith("-")
        ? "tools"
        : "tool"
      : FORMS[command === "jobs" ? `jobs ${second}` : command];
  const answer = JSON.parse(out);
  const isFailure = form !== "results" && !Array.isArray(answer) && Object.keys(answer).join() === "error";
  const name = isFailure ? "failure" : form;
  const validate = ajv.getSchema(`output#/$defs/${name}`);
  expect({ args, name, isKnown: validate !== undefined }).toMatchObject({ isKnown: true });
  validate?.(answer);
  expect({ args, name, errors: validate?.errors ?? [] }).toEqual({ args, name, errors: [] });
};
