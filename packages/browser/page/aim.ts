import type { Dialog, Element } from "@ownmcp.dev/format/change";
import { type Act, type FormSeen, type Forms, forms } from "./form.ts";
import { type Found, type Root, type Sight, sight } from "./sight.ts";

interface Pressing {
  readonly type: string;
  readonly isTrusted: boolean;
  readonly composedPath: () => ReadonlyArray<unknown>;
  readonly preventDefault: () => void;
  readonly stopImmediatePropagation: () => void;
}

export type Verdict = "none" | "begun" | "clicked" | "stopped" | "cut" | "missed" | "gone";

interface Labelling extends Found {
  readonly control?: Found | null;
}

interface Armed {
  verdict: Verdict;
  readonly holds: (event: Pressing) => boolean;
}

declare const location: { readonly href: string; readonly origin: string };
declare const innerWidth: number;
declare const innerHeight: number;
declare const addEventListener: (type: string, hear: (event: Pressing) => void, options: { readonly capture: true }) => void;
declare const document: Root & { readonly readyState: string; readonly documentElement: { readonly lang: string } };
declare const globalThis: { ownmcpArmed?: Armed | "released" };

export type RowAt = { readonly select: string; readonly path: string };

export type Course = {
  readonly row?: RowAt;
  readonly compare: ReadonlyArray<string>;
  readonly ends: ReadonlyArray<Element>;
  readonly submits: ReadonlyArray<Element>;
  readonly dialogs: ReadonlyArray<Dialog>;
};

export type Wanted =
  | (Element & { readonly as: "opens" | "opens in row" | "submits" })
  | (Element & { readonly as: "discards"; readonly dialog: number })
  | { readonly as: "goes" | "sends" | "unchecks" }
  | { readonly as: "fills"; readonly label: string; readonly option?: string }
  | { readonly as: "picks"; readonly option: string };

export type Standing = {
  readonly landing: string;
  readonly language: string;
  readonly asks: boolean;
  readonly rows: number;
  readonly compared: ReadonlyArray<{ readonly seen: number; readonly text: string }>;
  readonly ends: ReadonlyArray<number>;
  readonly forms: ReadonlyArray<number>;
  readonly form?: FormSeen;
};

export type Spot = { readonly kind: "at"; readonly x: number; readonly y: number } | { readonly kind: "none" | "several" | "covered" | "disabled" | "submit" };

export type Looked = { readonly loaded: boolean; readonly standing: Standing; readonly submits: number; readonly offers: ReadonlyArray<string>; readonly spot: Spot };

const look = ({ around, collapsed, fits, hitAt, isSeen, rootsIn, seenIn }: Sight, form: Forms, course: Course, { wanted, arms }: { readonly wanted?: Wanted; readonly arms: boolean }): Looked => {
  const pathOf = (href: string) => {
    const url = URL.parse(href, location.href);
    return url === null || url.origin !== location.origin ? undefined : url.pathname.replace(/\/$/u, "");
  };
  const rows = ({ row }: Course) => (row === undefined ? [] : seenIn(document, row).filter((found) => seenIn(found, { select: "a[href]" }).some((link) => pathOf(link.getAttribute("href") ?? "") === pathOf(row.path))));
  const standing = (): Standing => {
    const found = rows(course);
    const [place] = course.row === undefined ? [document] : found;
    const shown = form.shown();
    const seen = form.seen();
    const own = seen === undefined ? [] : around(shown[0]?.form ?? null);
    const modals = rootsIn(document).flatMap((root) => [...root.querySelectorAll(`dialog:modal, [role="dialog"][aria-modal="true"], [role="alertdialog"]`)]);
    return {
      landing: location.href,
      language: document.documentElement.lang,
      asks: modals.some((modal) => !own.includes(modal) && [modal, ...modal.querySelectorAll("*")].some(isSeen)),
      rows: found.length,
      compared: course.compare.map((select) => {
        const ones = place === undefined ? [] : seenIn(place, { select });
        return { seen: ones.length, text: collapsed(ones[0]?.innerText) };
      }),
      ends: course.ends.map((end) => seenIn(document, end).length),
      forms: shown.map(({ index }) => index),
      ...(seen === undefined ? {} : { form: seen }),
    };
  };
  const single = (found: ReadonlyArray<Found>) => found.map((element) => [element]);
  const wantedOnes = (): ReadonlyArray<ReadonlyArray<Found>> => {
    switch (wanted?.as) {
      case undefined: return [];
      case "opens":
      case "submits": return single(seenIn(document, wanted));
      case "opens in row": return single(rows(course).flatMap((row) => seenIn(row, wanted)));
      case "discards": {
        const root = form.rootOf(course.dialogs[wanted.dialog]);
        return root === undefined ? [] : single(seenIn(root, wanted));
      }
      case "goes": return single(form.nexts());
      case "sends": return single(form.submits());
      case "unchecks": return form.ticks();
      case "fills": return form.handles(wanted.label, wanted.option);
      case "picks": return single(form.offers().filter(({ innerText }) => collapsed(innerText) === wanted.option));
    }
  };
  const submits = [...course.submits, ...course.dialogs.map(({ submit }) => submit)];
  const isFilling = wanted?.as === "fills" || wanted?.as === "picks" || wanted?.as === "unchecks";
  const fieldOf = (element: Labelling) => element.control ?? [...element.querySelectorAll(`input[type="radio"], input[type="checkbox"]`)][0];
  const hits = (path: ReadonlyArray<Found>, element: Found) => {
    const inner = path.slice(0, path.indexOf(element));
    return path.includes(element) && !(isFilling && inner.some((part) => part.matches?.(`a[href], button, [role="link"], [role="button"]`) === true || (part.matches?.("input, select, textarea") === true && part !== fieldOf(element))));
  };
  const submitsAt = (path: ReadonlyArray<Found>) => wanted?.as !== "submits" && wanted?.as !== "sends" && path.some((part) => submits.some((submit) => fits(part, submit)));
  const places = [[0.5, 0.5], ...[0.25, 0.75, 0.05, 0.95].flatMap((across) => [0.5, 0.2, 0.8].map((down) => [across, down] as const))] as ReadonlyArray<readonly [number, number]>;
  const spotAt = (element: Found): Spot => {
    if (element.matches?.(`:disabled, [aria-disabled="true"]`) === true) return { kind: "disabled" };
    element.scrollIntoView({ block: "center", behavior: "instant" });
    const { left, top, width, height } = element.getBoundingClientRect();
    const [from, to] = [{ x: Math.max(0, left), y: Math.max(0, top) }, { x: Math.min(innerWidth, left + width), y: Math.min(innerHeight, top + height) }];
    const points = (isFilling ? places : places.slice(0, 1)).map(([across, down]) => ({ x: from.x + (to.x - from.x) * across, y: from.y + (to.y - from.y) * down }));
    const seen = points.map((point) => ({ ...point, path: around(hitAt(document, point.x, point.y)) }));
    const point = seen.find(({ path }) => hits(path, element));
    if (submitsAt(around(element)) || submitsAt(point?.path ?? seen[0]?.path ?? [])) return { kind: "submit" };
    return point === undefined ? { kind: "covered" } : { kind: "at", x: point.x, y: point.y };
  };
  const aimed = (found: ReadonlyArray<ReadonlyArray<Found>>): { readonly spot: Spot; readonly element?: Found } => {
    const [handles = []] = found;
    if (found.length > 1) return { spot: { kind: "several" } };
    let missed: Spot = { kind: "none" };
    for (const element of handles) {
      const spot = spotAt(element);
      if (spot.kind === "at") return { spot, element };
      if (missed.kind === "none") missed = spot;
    }
    return { spot: missed };
  };
  const shapeOf = ({ form: seen, ...rest }: Standing) => JSON.stringify(isFilling ? [rest, seen?.fields.map(({ label, kind }) => [label, kind])] : [rest, seen], (name, value: unknown) => (name === "element" ? undefined : value));
  const { spot, element } = aimed(wantedOnes());
  const inDialogs = course.dialogs.flatMap((dialog) => {
    const root = form.rootOf(dialog);
    return root === undefined ? [] : seenIn(root, dialog.submit);
  });
  const seen = { loaded: document.readyState === "complete", standing: standing(), submits: course.submits.flatMap((submit) => seenIn(document, submit)).length + inDialogs.length, offers: form.offers().map(({ innerText }) => collapsed(innerText)), spot };
  if (!arms) return seen;
  const before = shapeOf(seen.standing);
  globalThis.ownmcpArmed = {
    verdict: "none",
    holds: (event) => {
      const [again, ...more] = wantedOnes();
      return spot.kind === "at" && element !== undefined && again?.includes(element) === true && more.length === 0 && hits(event.composedPath() as ReadonlyArray<Found>, element) && !submitsAt(around(element)) && shapeOf(standing()) === before;
    },
  };
  return seen;
};

const listen = (until: number) => {
  const holds = (armed: Armed, event: Pressing) => {
    try {
      return armed.holds(event);
    } catch {
      return false;
    }
  };
  const hear = (event: Pressing) => {
    const armed = globalThis.ownmcpArmed;
    if (!event.isTrusted || armed === "released" || armed?.verdict === "clicked") return;
    if (armed === undefined || armed.verdict === "missed") {
      if (Date.now() >= until) return;
      globalThis.ownmcpArmed = { verdict: "missed", holds: () => false };
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    const isFirst = armed.verdict === "none";
    if ((isFirst || armed.verdict === "begun") && holds(armed, event)) {
      armed.verdict = event.type === "click" ? "clicked" : "begun";
      return;
    }
    if (armed.verdict !== "stopped") armed.verdict = isFirst ? "stopped" : "cut";
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) addEventListener(type, hear, { capture: true });
};

const judged = (): Verdict => {
  const armed = globalThis.ownmcpArmed;
  if (armed === undefined) return "gone";
  return armed === "released" ? "none" : armed.verdict;
};

const release = () => {
  globalThis.ownmcpArmed = "released";
  return true;
};

export const listening = (until: number) => `"use strict"; (${listen.toString()})(${until})`;

export const releasing = `"use strict"; (${release.toString()})()`;
const acted = (form: Forms, act: Act) => form.act(act);

const withForms = (dialogs: ReadonlyArray<Dialog>, work: string) => `"use strict"; { const seeing = (${sight.toString()})(); const forms = (${forms.toString()})(seeing, ${JSON.stringify(dialogs)}); ${work} }`;


export const looking = (course: Course, wanted?: Wanted, arms = false) => withForms(course.dialogs, `(${look.toString()})(seeing, forms, ${JSON.stringify(course)}, ${JSON.stringify({ wanted, arms })})`);

export const acting = (dialogs: ReadonlyArray<Dialog>, act: Act) => withForms(dialogs, `(${acted.toString()})(forms, ${JSON.stringify(act)})`);

export const judging = `"use strict"; (${judged.toString()})()`;
