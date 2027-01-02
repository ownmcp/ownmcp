import type { Element } from "@ownmcp.dev/format/change";

type Box = { readonly left: number; readonly top: number; readonly width: number; readonly height: number };

interface Root {
  readonly querySelectorAll: (selector: string) => Iterable<Found>;
  readonly elementFromPoint: (x: number, y: number) => Found | null;
}

interface Found extends Pick<Root, "querySelectorAll"> {
  readonly innerText?: string;
  readonly textContent: string | null;
  readonly parentNode: Found | null;
  readonly host?: Found;
  readonly shadowRoot: Root | null;
  readonly getAttribute: (name: string) => string | null;
  readonly getBoundingClientRect: () => Box;
  readonly checkVisibility: (options: { readonly visibilityProperty: true; readonly opacityProperty: true }) => boolean;
  readonly scrollIntoView: (options: { readonly block: "center"; readonly behavior: "instant" }) => void;
  readonly matches?: (selector: string) => boolean;
}

interface Pressing {
  readonly type: string;
  readonly isTrusted: boolean;
  readonly composedPath: () => ReadonlyArray<unknown>;
  readonly preventDefault: () => void;
  readonly stopImmediatePropagation: () => void;
}

export type Verdict = "none" | "begun" | "clicked" | "stopped" | "cut";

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
};

export type Wanted = Element & { readonly role: "opens" | "submits"; readonly inRow?: true };

export type Standing = {
  readonly landing: string;
  readonly language: string;
  readonly asks: boolean;
  readonly rows: number;
  readonly compared: ReadonlyArray<{ readonly seen: number; readonly text: string }>;
  readonly ends: ReadonlyArray<number>;
};

export type Spot = { readonly kind: "at"; readonly x: number; readonly y: number } | { readonly kind: "none" | "several" | "covered" | "disabled" | "submit" };

export type Looked = { readonly loaded: boolean; readonly standing: Standing; readonly submits: number; readonly spot: Spot };

const look = (course: Course, { wanted, arms }: { readonly wanted?: Wanted; readonly arms: boolean }): Looked => {
  const collapsed = (text: string | null | undefined) => (text ?? "").replace(/\s+/gu, " ").trim();
  const isSeen = (element: Found) => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  };
  const fits = (element: Found, { select, text }: Element) => element.matches?.(select) === true && (text === undefined || [element.innerText, element.textContent].some((own) => text.some((one) => collapsed(one) === collapsed(own))));
  const seenIn = (root: Pick<Root, "querySelectorAll">, element: Element) => [...root.querySelectorAll(element.select)].filter((found) => fits(found, element) && isSeen(found));
  const rootsIn = (root: Pick<Root, "querySelectorAll">): ReadonlyArray<Pick<Root, "querySelectorAll">> => [root, ...[...root.querySelectorAll("*")].flatMap(({ shadowRoot }) => (shadowRoot === null ? [] : rootsIn(shadowRoot)))];
  const pathOf = (href: string) => {
    const url = URL.parse(href, location.href);
    return url === null || url.origin !== location.origin ? undefined : url.pathname.replace(/\/$/u, "");
  };
  const rows = ({ row }: Course) => (row === undefined ? [] : seenIn(document, row).filter((found) => seenIn(found, { select: "a[href]" }).some((link) => pathOf(link.getAttribute("href") ?? "") === pathOf(row.path))));
  const standing = (): Standing => {
    const found = rows(course);
    const [place] = course.row === undefined ? [document] : found;
    const modals = rootsIn(document).flatMap((root) => [...root.querySelectorAll(`dialog:modal, [role="dialog"][aria-modal="true"], [role="alertdialog"]`)]);
    return {
      landing: location.href,
      language: document.documentElement.lang,
      asks: modals.some((modal) => [modal, ...modal.querySelectorAll("*")].some(isSeen)),
      rows: found.length,
      compared: course.compare.map((select) => {
        const seen = place === undefined ? [] : seenIn(place, { select });
        return { seen: seen.length, text: collapsed(seen[0]?.innerText) };
      }),
      ends: course.ends.map((end) => seenIn(document, end).length),
    };
  };
  const wantedOnes = () => (wanted === undefined ? [] : (wanted.inRow === undefined ? [document] : rows(course)).flatMap((place) => seenIn(place, wanted)));
  const around = (element: Found | null): ReadonlyArray<Found> => (element === null ? [] : [element, ...around(element.parentNode ?? element.host ?? null)]);
  const hitAt = (root: Root, x: number, y: number): Found | null => {
    const hit = root.elementFromPoint(x, y);
    return hit === null || hit.shadowRoot === null ? hit : (hitAt(hit.shadowRoot, x, y) ?? hit);
  };
  const submitsAt = (path: ReadonlyArray<Found>) => wanted?.role !== "submits" && path.some((part) => course.submits.some((submit) => fits(part, submit)));
  const spotOf = (found: ReadonlyArray<Found>): Spot => {
    const [element] = found;
    if (element === undefined) return { kind: "none" };
    if (found.length > 1) return { kind: "several" };
    if (element.matches?.(`:disabled, [aria-disabled="true"]`) === true) return { kind: "disabled" };
    element.scrollIntoView({ block: "center", behavior: "instant" });
    const { left, top, width, height } = element.getBoundingClientRect();
    const [x, y] = [(Math.max(0, left) + Math.min(innerWidth, left + width)) / 2, (Math.max(0, top) + Math.min(innerHeight, top + height)) / 2];
    const path = around(hitAt(document, x, y));
    return submitsAt(around(element)) || submitsAt(path) ? { kind: "submit" } : path.includes(element) ? { kind: "at", x, y } : { kind: "covered" };
  };
  const found = wantedOnes();
  const spot = spotOf(found);
  const seen = { loaded: document.readyState === "complete", standing: standing(), submits: course.submits.flatMap((submit) => seenIn(document, submit)).length, spot };
  if (!arms) return seen;
  const [element] = found;
  const before = JSON.stringify(seen.standing);
  globalThis.ownmcpArmed = {
    verdict: "none",
    holds: (event) => {
      const [again, ...more] = wantedOnes();
      return spot.kind === "at" && again === element && more.length === 0 && event.composedPath().includes(element) && !submitsAt(around(element ?? null)) && JSON.stringify(standing()) === before;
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
    if (armed === undefined) {
      if (Date.now() >= until) return;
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
  return armed === undefined || armed === "released" ? "none" : armed.verdict;
};

const release = () => {
  globalThis.ownmcpArmed = "released";
  return true;
};

export const listening = (until: number) => `"use strict"; (${listen.toString()})(${until})`;

export const releasing = `"use strict"; (${release.toString()})()`;

export const looking = (course: Course, wanted?: Wanted, arms = false) => `"use strict"; (${look.toString()})(${JSON.stringify(course)}, ${JSON.stringify({ wanted, arms })})`;

export const judging = `"use strict"; (${judged.toString()})()`;
