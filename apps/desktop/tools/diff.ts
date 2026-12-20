import ts from "typescript";
import { twMerge } from "tailwind-merge";
import { buttonVariants } from "../src/effect/ui/button.ts";
import { checkboxClass, checkboxIndicatorClass } from "../src/effect/ui/checkbox.ts";
import { dropdownMenuContentClass, dropdownMenuItemClass } from "../src/effect/ui/dropdown-menu.ts";
import { scrollAreaClass, scrollAreaScrollbarClass, scrollAreaThumbClass, scrollAreaViewportClass } from "../src/effect/ui/scroll-area.ts";
import { selectContentClass, selectIconClass, selectItemClass, selectItemIndicatorClass, selectTriggerClass, selectViewportClass } from "../src/effect/ui/select.ts";

const pin = "2c50268a381f25cce7355bc6b837c513271faf46";

const effectOnly = new Set(["data-disabled:pointer-events-none", "data-disabled:opacity-50"]);

type Recipe = { readonly base: string; readonly variants: Readonly<Record<string, Readonly<Record<string, string>>>> };

const starterSource = async (path: string) => {
  const response = await fetch(`https://raw.githubusercontent.com/stickerdaniel/saas-starter/${pin}/packages/ui/src/components/ui/${path}`);
  if (!response.ok) throw new Error(`The starter pin has no ${path}: ${response.status}.`);
  return response.text();
};

const text = (node: ts.Node | undefined): string => {
  if (node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) return node.text;
  throw new Error("The starter recipe holds a value that is not a string literal.");
};

const keyOf = (name: ts.PropertyName) => (ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : name.getText());

const entries = (node: ts.Node | undefined) => {
  if (node === undefined || !ts.isObjectLiteralExpression(node)) throw new Error("The starter recipe is not an object literal.");
  return node.properties.filter(ts.isPropertyAssignment).map((property) => [keyOf(property.name), property.initializer] as const);
};

const recipeOf = (svelte: string): Recipe => {
  const file = ts.createSourceFile("button.ts", svelte, ts.ScriptTarget.Latest, true);
  let found: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "tv") found = node.arguments[0];
    else ts.forEachChild(node, visit);
  };
  visit(file);
  const recipe = new Map(entries(found));
  return {
    base: text(recipe.get("base")),
    variants: Object.fromEntries(entries(recipe.get("variants")).map(([axis, values]) => [axis, Object.fromEntries(entries(values).map(([value, classes]) => [value, text(classes)]))])),
  };
};

const classes = (value: string, skip: ReadonlySet<string> = new Set()) => new Set(twMerge(value).split(/\s+/).filter((token) => token !== "" && !skip.has(token)));

const differences = (ours: Set<string>, theirs: Set<string>) => [...[...ours].filter((token) => !theirs.has(token)).map((token) => `+${token}`), ...[...theirs].filter((token) => !ours.has(token)).map((token) => `-${token}`)];

const starter = recipeOf(await starterSource("button/button.svelte"));
const axes = ["variant", "size", "shape", "justify", "affordance"] as const;
const chosen = { variant: "default", size: "default", shape: "default", justify: "center", affordance: "none" } as const;
const defaults = (axis: (typeof axes)[number]) =>
  axes
    .filter((other) => other !== axis)
    .map((other) => starter.variants[other]?.[chosen[other]] ?? "")
    .join(" ");
const failures: string[] = [];

for (const axis of axes) {
  const values = starter.variants[axis];
  if (values === undefined) {
    failures.push(`The starter button has no ${axis} axis.`);
    continue;
  }
  for (const [value, theirs] of Object.entries(values)) {
    const ours = buttonVariants({ [axis]: value } as Parameters<typeof buttonVariants>[0]);
    const delta = differences(classes(ours, effectOnly), classes(`${starter.base} ${defaults(axis)} ${theirs}`, effectOnly));
    console.log(`${delta.length === 0 ? "same" : "DIFF"}  button ${axis}=${value}${delta.length === 0 ? "" : `  ${delta.join(" ")}`}`);
    if (delta.length > 0) failures.push(`button ${axis}=${value}`);
  }
}

const kitNames: ReadonlyArray<readonly [string, string]> = [
  ["--bits-select-anchor-width", "--anchor-width"],
  ["--bits-dropdown-menu-anchor-width", "--anchor-width"],
];

const bitsOnly = new Set(["h-(--bits-select-anchor-height)"]);

const slotClass = (svelte: string, file: string, marker: string) => {
  const start = svelte.indexOf(marker);
  if (start === -1) throw new Error(`The starter ${file} has no ${marker}.`);
  const match = /class=(?:"([^"]*)"|\{cn\(\s*(?:'([^']*)'|"([^"]*)"))/.exec(svelte.slice(start));
  const found = match?.[1] ?? match?.[2] ?? match?.[3];
  if (found === undefined) throw new Error(`The starter ${file} has no class after ${marker}.`);
  return kitNames.reduce((value, [bits, kit]) => value.replaceAll(bits, kit), found);
};

const slots: ReadonlyArray<readonly [name: string, file: string, marker: string, ours: string]> = [
  ["checkbox", "checkbox/checkbox.svelte", 'data-slot="checkbox"', checkboxClass],
  ["checkbox-indicator", "checkbox/checkbox.svelte", 'data-slot="checkbox-indicator"', checkboxIndicatorClass],
  ["scroll-area", "scroll-area/scroll-area.svelte", 'data-slot="scroll-area"', scrollAreaClass],
  ["scroll-area-viewport", "scroll-area/scroll-area.svelte", 'data-slot="scroll-area-viewport"', scrollAreaViewportClass],
  ["scroll-area-scrollbar", "scroll-area/scroll-area-scrollbar.svelte", 'data-slot="scroll-area-scrollbar"', scrollAreaScrollbarClass],
  ["scroll-area-thumb", "scroll-area/scroll-area-scrollbar.svelte", 'data-slot="scroll-area-thumb"', scrollAreaThumbClass],
  ["select-trigger", "select/select-trigger.svelte", 'data-slot="select-trigger"', selectTriggerClass],
  ["select-trigger icon", "select/select-trigger.svelte", "<ChevronDownIcon", selectIconClass],
  ["select-content", "select/select-content.svelte", 'data-slot="select-content"', selectContentClass],
  ["select-content viewport", "select/select-content.svelte", "<SelectPrimitive.Viewport", selectViewportClass],
  ["select-item", "select/select-item.svelte", 'data-slot="select-item"', selectItemClass],
  ["select-item indicator", "select/select-item.svelte", "<span", selectItemIndicatorClass],
  ["dropdown-menu-content", "dropdown-menu/dropdown-menu-content.svelte", 'data-slot="dropdown-menu-content"', dropdownMenuContentClass],
  ["dropdown-menu-item", "dropdown-menu/dropdown-menu-item.svelte", 'data-slot="dropdown-menu-item"', dropdownMenuItemClass],
];

const sources = new Map(await Promise.all([...new Set(slots.map(([, file]) => file))].map(async (file) => [file, await starterSource(file)] as const)));

for (const [name, file, marker, ours] of slots) {
  const theirs = new Set([...classes(slotClass(sources.get(file) ?? "", file, marker))].filter((token) => !bitsOnly.has(token)));
  const delta = differences(classes(ours), theirs);
  console.log(`${delta.length === 0 ? "same" : "DIFF"}  ${name}${delta.length === 0 ? "" : `  ${delta.join(" ")}`}`);
  if (delta.length > 0) failures.push(name);
}

if (failures.length > 0) {
  console.error(`${failures.length} recipes differ from the starter at ${pin.slice(0, 10)}.`);
  process.exit(1);
}
console.log(`Every button recipe and the checkbox, scroll area, select and dropdown menu slots match the starter at ${pin.slice(0, 10)}.`);
