import { Schema } from "effect";
import { BrandColor, checkLogo, logoFile, svgNamespace } from "../brand.ts";
import { formatName, formatVersion, type RecipeDocument } from "../document.ts";
import { draftedOperation, openIn, subjectOf, withDerived } from "./draft.ts";
import type { OutlinedRequest } from "./outline.ts";
import type { TaskRecording } from "./recorded.ts";

export const standardLimits: RecipeDocument["limits"] = {
  classes: { read: { window: "utcDay", recommended: 200, maximum: 1000 }, change: { window: "utcDay", recommended: 20, maximum: 50 } },
  routes: { api: { perMinute: 20 } },
  accountPerDay: 1000,
};

const neutralLogo = `<svg xmlns="${svgNamespace}" viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 2a8 8 0 1 1 0 16 8 8 0 0 1 0-16Z"/></svg>`;
const neutralColor = "#6B7280";

const isLogo = (icon: string | undefined): icon is string => icon !== undefined && checkLogo(new TextEncoder().encode(icon)).length === 0;

export const probesIn = (outline: ReadonlyArray<OutlinedRequest>, subject?: string): ReadonlyArray<string> =>
  outline.flatMap((request) => {
    const isSteady = request.values.every(({ sources: [first] }) => first?.from === "constant" || first?.from === "cookie");
    const isAnswered = request.occurrences.some(({ hop }) => hop.status !== null && hop.status >= 200 && hop.status < 300);
    return request.method === "GET" && isSteady && isAnswered && (subject === undefined || subjectOf(request, subject) !== undefined) ? [request.id] : [];
  });

export interface Started {
  readonly document: RecipeDocument;
  readonly logo: string;
  readonly open: ReadonlyArray<string>;
}

export const startedRecipe = (outline: ReadonlyArray<OutlinedRequest>, { id, name, probe, recordings }: { readonly id: string; readonly name: string; readonly probe: string; readonly recordings: ReadonlyArray<TaskRecording> }, subject?: string): Started | undefined => {
  const request = probesIn(outline, subject).includes(probe) ? outline.find((one) => one.id === probe) : undefined;
  if (request === undefined) return undefined;
  const icon = recordings.map(({ look }) => look?.icon).find(isLogo);
  const themeColor = recordings.map(({ look }) => look?.themeColor).find((color) => Schema.is(BrandColor)(color));
  const pointer = subjectOf(request, subject);
  const drafted = draftedOperation(request, { request: probe, set: { projection: pointer === undefined ? "#" : { id: pointer }, class: "read", route: "api" } }, subject);
  const document: RecipeDocument = {
    format: formatName,
    version: formatVersion,
    id,
    name,
    logo: logoFile,
    brandColor: themeColor ?? neutralColor,
    operations: { probe: drafted.operation },
    tools: {},
    auth: { kind: subject === undefined ? "anonymous" : "browserSession", probe: "probe" },
    limits: standardLimits,
  };
  return { document: { ...document, auth: withDerived(document, [drafted]) }, logo: icon ?? neutralLogo, open: openIn("probe", drafted) };
};
