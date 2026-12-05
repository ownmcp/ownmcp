import type { Linter } from "eslint";

type Position = { readonly line: number; readonly column: number };

const script = /(<script\b[^>]*>)([\s\S]*?)<\/script>/g;

const loaded = /\bimport\s*\(/g;

const blank = (text: string) => text.replace(/[^\n]/g, " ");

const positionOf = (text: string, index: number): Position => {
  const before = text.slice(0, index).split("\n");
  return { line: before.length, column: (before.at(-1)?.length ?? 0) + 1 };
};

const calls = new Map<string, readonly Position[]>();

const atCall = (positions: readonly Position[]) => (message: Linter.LintMessage): Linter.LintMessage => {
  const { endLine: _endLine, endColumn: _endColumn, ...located } = message;
  return { ...located, ...(positions[message.line - 1] ?? positions[0]) };
};

export const svelteScripts: Linter.Processor = {
  meta: { name: "svelte-scripts" },
  preprocess: (text, filename) => {
    const scripts = Array.from(text.matchAll(script));
    const markup = Array.from(text.replace(script, blank).matchAll(loaded), ({ index }) => positionOf(text, index));
    calls.set(filename, markup);
    return [
      ...scripts.map(({ index, 1: open = "", 2: body = "" }, number) => ({
        text: blank(text.slice(0, index + open.length)) + body,
        filename: `${number}.ts`,
      })),
      { text: markup.map(() => "import(markup);").join("\n"), filename: "markup.ts" },
    ];
  },
  postprocess: (messages, filename) => {
    const positions = calls.get(filename) ?? [];
    calls.delete(filename);
    return messages.flatMap((block, index) => (index === messages.length - 1 ? block.map(atCall(positions)) : block));
  },
};
