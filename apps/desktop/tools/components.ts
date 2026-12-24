import ts from "typescript";
import { twMerge } from "tailwind-merge";
import { buttonVariants } from "../src/effect/ui/button.ts";
import { checkboxClass, checkboxIndicatorClass } from "../src/effect/ui/checkbox.ts";
import { dialogContentClass, dialogDescriptionClass, dialogFooterClass, dialogHeaderClass, dialogOverlayClass, dialogTitleClass } from "../src/effect/ui/dialog.ts";
import { dropdownMenuContentClass, dropdownMenuItemClass } from "../src/effect/ui/dropdown-menu.ts";
import { scrollAreaClass, scrollAreaScrollbarClass, scrollAreaThumbClass, scrollAreaViewportClass } from "../src/effect/ui/scroll-area.ts";
import { selectContentClass, selectIconClass, selectItemClass, selectItemIndicatorClass, selectTriggerClass, selectViewportClass } from "../src/effect/ui/select.ts";
import { sidebarContainerClass, sidebarGapClass, sidebarInnerClass, sidebarInsetClass, sidebarWrapperClass } from "../src/effect/ui/sidebar.ts";
import { sliderClass, sliderRangeClass, sliderThumbClass, sliderTrackClass } from "../src/effect/ui/slider.ts";
import { tooltipContentClass } from "../src/effect/ui/tooltip.ts";

export type Components = Readonly<Record<string, string>>;

const directory = "packages/ui/src/components/ui";

const effectOnly = new Set(["data-disabled:pointer-events-none", "data-disabled:opacity-50"]);

type Recipe = { readonly base: string; readonly variants: Readonly<Record<string, Readonly<Record<string, string>>>> };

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

const classes = (value: string, skip: ReadonlySet<string> = new Set()) =>
  [...new Set(twMerge(value).split(/\s+/))].filter((token) => token !== "" && !skip.has(token)).sort().join(" ");

const chosen: Readonly<Record<string, string>> = { variant: "default", size: "default", shape: "default", justify: "center", affordance: "none" };

const starterButton = (svelte: string): Components => {
  const { base, variants } = recipeOf(svelte);
  return Object.fromEntries(
    Object.entries(variants).flatMap(([axis, values]) => {
      const others = Object.entries(variants).filter(([other]) => other !== axis).map(([other, options]) => options[chosen[other] ?? ""] ?? "");
      return Object.entries(values).map(([value, own]) => [`button ${axis}=${value}`, classes([base, ...others, own].join(" "), effectOnly)]);
    }),
  );
};

const kitNames: ReadonlyArray<readonly [string, string]> = [
  ["--bits-select-anchor-width", "--anchor-width"],
  ["--bits-dropdown-menu-anchor-width", "--anchor-width"],
  ["--bits-tooltip-content-transform-origin", "--transform-origin"],
];

type Difference = { readonly starter: ReadonlySet<string>; readonly desktop: ReadonlySet<string> };

const bitsOnly: Difference = { starter: new Set(["h-(--bits-select-anchor-height)"]), desktop: new Set() };

const oneDialogWidth: Difference = { starter: new Set(["max-w-[calc(100%-2rem)]", "sm:max-w-sm"]), desktop: new Set(["max-w-[min(24rem,calc(100%-2rem))]"]) };

const footerBar = ["-mx-(--dialog-inset)", "-mb-(--dialog-inset)", "rounded-b-xl", "border-t", "bg-muted/50", "px-(--dialog-inset)", "py-4"];

const footerPhoneStack = ["flex-col-reverse", "sm:flex-row", "sm:justify-end"];

const plainFooterRow: Difference = { starter: new Set([...footerBar, ...footerPhoneStack]), desktop: new Set(["justify-end"]) };

const inputInThumb: Difference = {
  starter: new Set(["focus-visible:ring-4", "focus-visible:outline-hidden", "disabled:pointer-events-none", "disabled:opacity-50"]),
  desktop: new Set(["has-focus-visible:ring-4"]),
};

const literals = (expression: string) => {
  const file = ts.createSourceFile("class.ts", `(${expression})`, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "cn") found.push(...node.arguments.filter(ts.isStringLiteral).map((argument) => argument.text));
    else ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
};

const closingBrace = (source: string, open: number) => {
  let depth = 0;
  for (let at = open; at < source.length; at += 1) {
    if (source[at] === "{") depth += 1;
    if (source[at] === "}") depth -= 1;
    if (depth === 0) return at;
  }
  throw new Error("The starter class has no closing brace.");
};

const slotClass = (svelte: string, file: string, marker: string) => {
  const start = svelte.indexOf(marker);
  if (start === -1) throw new Error(`The starter ${file} has no ${marker}.`);
  const at = svelte.indexOf("class=", start) + "class=".length;
  const found = svelte[at] === "{" ? literals(svelte.slice(at + 1, closingBrace(svelte, at))).join(" ") : svelte.slice(at + 1, svelte.indexOf('"', at + 1));
  if (at < "class=".length || found === "") throw new Error(`The starter ${file} has no class after ${marker}.`);
  return kitNames.reduce((value, [bits, kit]) => value.replaceAll(bits, kit), found);
};

const slots: ReadonlyArray<readonly [name: string, file: string, marker: string, ours: string, difference?: Difference]> = [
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
  ["dialog-overlay", "dialog/dialog-overlay.svelte", 'data-slot="dialog-overlay"', dialogOverlayClass],
  ["dialog-content", "dialog/dialog-content.svelte", 'data-slot="dialog-content"', dialogContentClass, oneDialogWidth],
  ["dialog-header", "dialog/dialog-header.svelte", 'data-slot="dialog-header"', dialogHeaderClass],
  ["dialog-footer", "dialog/dialog-footer.svelte", 'data-slot="dialog-footer"', dialogFooterClass, plainFooterRow],
  ["dialog-title", "dialog/dialog-title.svelte", 'data-slot="dialog-title"', dialogTitleClass],
  ["dialog-description", "dialog/dialog-description.svelte", 'data-slot="dialog-description"', dialogDescriptionClass],
  ["dropdown-menu-content", "dropdown-menu/dropdown-menu-content.svelte", 'data-slot="dropdown-menu-content"', dropdownMenuContentClass],
  ["dropdown-menu-item", "dropdown-menu/dropdown-menu-item.svelte", 'data-slot="dropdown-menu-item"', dropdownMenuItemClass],
  ["slider", "slider/slider.svelte", 'data-slot="slider"', sliderClass],
  ["slider-track", "slider/slider.svelte", 'data-slot="slider-track"', sliderTrackClass],
  ["slider-range", "slider/slider.svelte", 'data-slot="slider-range"', sliderRangeClass],
  ["slider-thumb", "slider/slider.svelte", 'data-slot="slider-thumb"', sliderThumbClass, inputInThumb],
  ["sidebar-wrapper", "sidebar/sidebar-provider.svelte", 'data-slot="sidebar-wrapper"', sidebarWrapperClass],
  ["sidebar-gap", "sidebar/sidebar.svelte", 'data-slot="sidebar-gap"', sidebarGapClass],
  ["sidebar-container", "sidebar/sidebar.svelte", 'data-slot="sidebar-container"', sidebarContainerClass],
  ["sidebar-inner", "sidebar/sidebar.svelte", 'data-slot="sidebar-inner"', sidebarInnerClass],
  ["sidebar-inset", "sidebar/sidebar-inset.svelte", 'data-slot="sidebar-inset"', sidebarInsetClass],
  ["tooltip-content", "tooltip/tooltip-content.svelte", 'data-slot="tooltip-content"', tooltipContentClass],
];

export const starterComponents = async (read: (file: string) => Promise<string>): Promise<Components> => {
  const files = [...new Set(["button/button.svelte", ...slots.map(([, file]) => file)])];
  const sources = new Map(await Promise.all(files.map(async (file) => [file, await read(`${directory}/${file}`)] as const)));
  return {
    ...starterButton(sources.get("button/button.svelte") ?? ""),
    ...Object.fromEntries(slots.map(([name, file, marker, , { starter } = bitsOnly]) => [name, classes(slotClass(sources.get(file) ?? "", file, marker), starter)])),
  };
};

const localButton = (name: string) => {
  const [axis = "", value = ""] = name.slice("button ".length).split("=");
  return classes(buttonVariants({ [axis]: value } as Parameters<typeof buttonVariants>[0]), effectOnly);
};

export const localComponents = (names: ReadonlyArray<string>): Components => {
  const drawn = new Map(slots.map(([name, , , ours, { desktop } = bitsOnly]) => [name, classes(ours, desktop)]));
  return Object.fromEntries(names.map((name) => [name, name.startsWith("button ") ? localButton(name) : (drawn.get(name) ?? "")]));
};
