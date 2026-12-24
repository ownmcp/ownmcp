import { type Cause, Runtime, Schema, SchemaIssue } from "effect";
import type { ToolDefinition } from "./tool.ts";

const located = SchemaIssue.makeFormatterStandardSchemaV1();

const namesIn = (issue: SchemaIssue.Issue): ReadonlyArray<PropertyKey> => [
  ...("ast" in issue && issue.ast._tag === "Objects" ? issue.ast.propertySignatures.map(({ name }) => name) : []),
  ...("issue" in issue ? namesIn(issue.issue) : []),
  ...("issues" in issue ? issue.issues.flatMap(namesIn) : []),
];

export class Said extends Error {
  private constructor(text: string, options?: ErrorOptions) {
    super(text, options);
  }

  static line(text: TemplateStringsArray, ...words: ReadonlyArray<number | ToolDefinition | Said>) {
    return new Said(String.raw({ raw: text }, ...words.map((word) => (typeof word === "number" ? word : word instanceof Said ? word.message : word.name))));
  }

  static misfit(issue: SchemaIssue.Issue) {
    const named = new Set(namesIn(issue));
    const step = (part: PropertyKey | { readonly key: PropertyKey }) => {
      const key = typeof part === "object" ? part.key : part;
      return typeof key === "number" ? `[${key}]` : named.has(key) ? `[${JSON.stringify(key)}]` : "[unnamed key]";
    };
    return new Said(located(issue).issues.map(({ message, path = [] }) => (path.length === 0 ? message : `${message} at ${path.map(step).join("")}`)).join("; "));
  }

  because(cause: unknown) {
    return new Said(this.message, { cause });
  }
}

export const said = Said.line;

const wordOf = (value: unknown) => (typeof value === "string" && /^\w{1,40}$/.test(value) ? value : undefined);

const fieldOf = (value: unknown, field: string): unknown => (typeof value === "object" && value !== null ? Reflect.get(value, field) : undefined);

export const classOf = (error: unknown) => wordOf(fieldOf(error, "_tag")) ?? wordOf(fieldOf(error, "name")) ?? typeof error;

const frame = /^\s+at (?:(.+) \()?(?:.*[\\/])?([^\\/()]+:\d+:\d+)\)?$/;

const framesOf = ({ message, stack = "" }: Error) => {
  const headed = message !== "" && stack.includes(message);
  if (!headed && !/^\w*\n/.test(stack)) return [];
  const lines = stack.slice(headed ? stack.indexOf(message) + message.length : 0).split("\n").slice(1);
  const library = lines.findIndex((line) => /~effect\/|Generator\.next/.test(line));
  return lines
    .slice(0, library === -1 ? undefined : library)
    .flatMap((line) => {
      const [, name, place] = frame.exec(line) ?? [];
      return place === undefined ? [] : [name === undefined ? place : `${name} (${place})`];
    })
    .slice(0, 5);
};

const spoken = (error: unknown): error is Error => error instanceof Said || (error instanceof Error && Runtime.errorExitCode in error);

const factsOf = (error: unknown) =>
  ["code", "errno", "osErrno", "operation"].flatMap((field) => {
    const value = fieldOf(error, field);
    const fact = Number.isSafeInteger(value) ? String(value) : wordOf(value);
    return fact === undefined ? [] : [`${field} ${fact}`];
  });

const issueOf = (error: unknown) => (Schema.isSchemaError(error) ? error.issue : SchemaIssue.isIssue(error) ? error : undefined);

const foreign = (error: unknown) => {
  const issue = issueOf(error);
  if (issue !== undefined) return `${classOf(error)}: ${Said.misfit(issue).message}`;
  return [[classOf(error), ...factsOf(error)].join(" "), ...(error instanceof Error ? framesOf(error) : [])].join(" at ");
};

export const traceOf = (error: unknown, depth = 0): string => {
  const own = spoken(error) ? error.message : foreign(error);
  const cause = fieldOf(error, "cause");
  return typeof cause === "object" && cause !== null && depth < 5 ? `${own}, caused by ${traceOf(cause, depth + 1)}` : own;
};

export const reasonOf = (reason: Cause.Reason<unknown>) => (reason._tag === "Interrupt" ? "interrupted" : traceOf(reason._tag === "Fail" ? reason.error : reason.defect));
