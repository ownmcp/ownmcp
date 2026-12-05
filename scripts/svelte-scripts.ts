import type { Linter } from "eslint";

const script = /(<script\b[^>]*>)([\s\S]*?)<\/script>/g;

const loaded = /\bimport\s*\(([^()]*)\)/g;

const blank = (text: string) => text.replace(/[^\n]/g, " ");

const markup = (text: string) => {
  const outside = text.replace(script, blank);
  return Array.from(outside.matchAll(loaded)).reduce((virtual, { index, 0: call, 1: source = "" }) => {
    const statement = `;import(${source.trim()})`.padEnd(call.length + 1);
    return virtual.slice(0, Math.max(index - 1, 0)) + statement + virtual.slice(index + call.length);
  }, blank(outside));
};

export const svelteScripts: Linter.Processor = {
  meta: { name: "svelte-scripts" },
  preprocess: (text) => [
    ...Array.from(text.matchAll(script), ({ index, 1: open = "", 2: body = "" }, number) => ({
      text: blank(text.slice(0, index + open.length)) + body,
      filename: `${number}.ts`,
    })),
    { text: markup(text), filename: "markup.ts" },
  ],
  postprocess: (messages) => messages.flat(),
};
