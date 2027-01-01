import type { Page } from "@ownmcp.dev/format/page";

type Box = { readonly left: number; readonly top: number; readonly width: number; readonly height: number };

interface Leaf {
  readonly nodeType: number;
  readonly textContent: string | null;
  readonly childNodes: Iterable<Leaf>;
}

interface Found extends Leaf {
  readonly innerText?: string;
  readonly getAttribute: (name: string) => string | null;
  readonly getBoundingClientRect: () => Box;
  readonly checkVisibility: (options?: { readonly visibilityProperty: true }) => boolean;
  readonly scrollIntoView: (options: { readonly block: "center" | "nearest"; readonly behavior: "instant" }) => void;
  readonly scrollTo: (options: { readonly top: number; readonly behavior: "instant" }) => void;
  readonly contains: (other: Found | null) => boolean;
  readonly querySelectorAll: (selector: string) => Iterable<Found>;
  readonly matches: (selector: string) => boolean;
  readonly shadowRoot: Pick<Found, "querySelectorAll"> | null;
  readonly parentElement: Found | null;
  readonly children: Iterable<Found>;
  readonly clientHeight: number;
  readonly scrollHeight: number;
  readonly scrollTop: number;
}

declare class CSSStyleSheet {
  replaceSync(text: string): void;
}

declare const location: { readonly href: string; readonly origin: string };
declare const getComputedStyle: (element: Found) => { readonly display: string; readonly overflowY: string };
declare const innerWidth: number;
declare const innerHeight: number;
declare const document: {
  readonly readyState: string;
  adoptedStyleSheets: ReadonlyArray<CSSStyleSheet>;
  readonly scrollingElement: Found | null;
  readonly documentElement: Found;
  readonly querySelector: (selector: string) => Found | null;
  readonly querySelectorAll: (selector: string) => Iterable<Found>;
  readonly elementFromPoint: (x: number, y: number) => Found | null;
};

export type Standing = { readonly landing: string; readonly asks: boolean };

export const standing = ({ regions, entries }: Page): Standing => {
  const rootsIn = (root: Pick<Found, "querySelectorAll">): ReadonlyArray<Pick<Found, "querySelectorAll">> => [root, ...[...root.querySelectorAll("*")].flatMap(({ shadowRoot }) => (shadowRoot === null ? [] : rootsIn(shadowRoot)))];
  const isSeen = (element: Found) => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && element.checkVisibility({ visibilityProperty: true });
  };
  const read = [...Object.values(regions), ...(entries === undefined ? [] : [entries])].map(({ select }) => document.querySelector(select));
  const modals = rootsIn(document).flatMap((root) => [...root.querySelectorAll(`dialog:modal, [role="dialog"][aria-modal="true"], [role="alertdialog"]`)]);
  return { landing: location.href, asks: modals.some((modal) => !read.some((part) => part !== null && modal.contains(part)) && [modal, ...modal.querySelectorAll("*")].some(isSeen)) };
};

export type Way = { readonly x: number; readonly y: number; readonly height: number; readonly top: number; readonly atEnd: boolean };

export type Look = {
  readonly loaded: boolean;
  readonly waits: boolean;
  readonly text: number;
  readonly entries: number;
  readonly passed: number;
  readonly empty: number;
  readonly first: number;
  readonly shown: number;
  readonly way: Way;
};

export const look = ({ page, kept, to }: { readonly page: Page; readonly kept: number | undefined; readonly to?: number }): Look => {
  const digestOf = (parts: ReadonlyArray<string>) => {
    let digest = 0;
    for (const part of parts) for (let index = 0; index <= part.length; index += 1) digest = (Math.imul(digest, 31) + (index === part.length ? 0 : part.charCodeAt(index)) + 1) | 0;
    return digest;
  };
  const isShown = (element: Found) => element.checkVisibility() || getComputedStyle(element).display === "contents";
  const isFilled = (element: Found) => (element.textContent ?? "").trim() !== "";
  const text = digestOf(Object.values(page.regions).map(({ select }) => document.querySelector(select)?.innerText ?? ""));

  const within = page.entries?.within === undefined ? null : document.querySelector(page.entries.within);
  const area = within !== null && within.scrollHeight > within.clientHeight + 1 && /auto|scroll/u.test(getComputedStyle(within).overflowY) ? within : undefined;
  area?.scrollIntoView({ block: "nearest", behavior: "instant" });
  const scroller = area ?? document.scrollingElement ?? document.documentElement;
  if (to !== undefined) scroller.scrollTo({ top: to, behavior: "instant" });
  const { left, top, width, height } = area?.getBoundingClientRect() ?? { left: 0, top: 0, width: innerWidth, height: innerHeight };
  const [from, until, above, below] = [Math.max(0, left), Math.min(innerWidth, left + width), Math.max(0, top), Math.min(innerHeight, top + height)];

  const entries = page.entries === undefined ? [] : [...document.querySelectorAll(page.entries.select)].filter(isShown);
  const filled = entries.filter(isFilled);
  const texts = filled.map(({ textContent }) => textContent ?? "");
  const signs = page.loading === undefined ? [] : [...document.querySelectorAll(page.loading)].filter((sign) => sign.checkVisibility({ visibilityProperty: true }));
  return {
    loaded: document.readyState !== "loading",
    waits: signs.some((sign) => kept === undefined || filled.slice(0, kept).some((entry) => entry.contains(sign))),
    text,
    entries: filled.length,
    passed: filled.filter((entry) => entry.getBoundingClientRect().top < below).length,
    empty: entries.length - filled.length,
    first: digestOf(texts.slice(0, 1)),
    shown: page.entries === undefined ? text : digestOf(texts),
    way: { x: (from + until) / 2, y: (above + below) / 2, height: Math.max(0, below - above), top: scroller.scrollTop, atEnd: scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2 },
  };
};

export type Bar = { readonly last: number; readonly isOpen: boolean; readonly shown: ReadonlyArray<number> };

export const barOf = (wanted: { readonly within: string; readonly button: string }): Bar => {
  const bar = document.querySelector(wanted.within);
  const isSeen = (element: Found) => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && element.checkVisibility({ visibilityProperty: true });
  };
  const isNumber = (text: string | null) => /^\s*\d+\s*$/u.test(text ?? "");
  const buttons = bar === null ? [] : [...bar.querySelectorAll(wanted.button)].filter(isSeen);
  const shown = buttons.filter(({ textContent }) => isNumber(textContent)).map(({ textContent }) => Number(textContent));
  if (bar === null || (shown.length === 0 && !isSeen(bar))) return { last: 0, isOpen: false, shown };
  const isText = 3;
  const partsOf = (part: Leaf): ReadonlyArray<Leaf> => (part.nodeType === isText ? [part] : [...buttons.filter((button) => button === part), ...[...part.childNodes].flatMap(partsOf)]);
  const parts = partsOf(bar);
  const numbers = parts.filter(({ nodeType, textContent }) => nodeType === isText && isNumber(textContent));
  const after = parts.slice(parts.findLastIndex((part) => numbers.includes(part)) + 1);
  const isOpen = after.some(({ nodeType, textContent }) => nodeType === isText && /\u2026|\.\.\./u.test(textContent ?? "")) || buttons.some((button) => after.includes(button) && !button.matches(`:disabled, [aria-disabled="true"]`));
  return { last: Math.max(0, ...numbers.map(({ textContent }) => Number(textContent))), isOpen, shown };
};

export type Spot = { readonly kind: "at"; readonly x: number; readonly y: number } | { readonly kind: "none" | "hidden" | "covered" | "several" };

export const spotOf = (wanted: { readonly within?: string; readonly button?: string; readonly text?: string }): Spot => {
  const middle = ({ left, top, width, height }: Box): Spot => {
    const [from, to] = [Math.max(0, left), Math.min(innerWidth, left + width)];
    const [above, below] = [Math.max(0, top), Math.min(innerHeight, top + height)];
    return to <= from || below <= above ? { kind: "none" } : { kind: "at", x: (from + to) / 2, y: (above + below) / 2 };
  };
  const { button: select, text } = wanted;
  const around = wanted.within === undefined ? document : document.querySelector(wanted.within);
  if (select === undefined) return around === null ? { kind: "none" } : "readyState" in around ? { kind: "at", x: innerWidth / 2, y: innerHeight / 2 } : middle(around.getBoundingClientRect());
  const hasSize = ({ width, height }: Box) => width > 0 && height > 0;
  const matchesIn = (place: Pick<Found, "querySelectorAll">) => [...place.querySelectorAll(select)].filter((element) => text === undefined || (element.textContent ?? "").trim() === text);
  const shown = (around === null ? [] : matchesIn(around)).filter((element) => element.checkVisibility({ visibilityProperty: true }) && hasSize(element.getBoundingClientRect()));
  const [button] = shown;
  if (button === undefined) return { kind: matchesIn(document).length === 0 ? "none" : "hidden" };
  if (shown.length > 1) return { kind: "several" };
  button.scrollIntoView({ block: "center", behavior: "instant" });
  const spot = middle(button.getBoundingClientRect());
  return spot.kind !== "at" || !button.contains(document.elementFromPoint(spot.x, spot.y)) ? { kind: "covered" } : spot;
};

type Link = { readonly kind: string; readonly name: string; readonly id?: string; readonly url?: string };

export type Extract =
  | { readonly kind: "absent" | "changed" }
  | { readonly kind: "read"; readonly fields: Readonly<Record<string, string>>; readonly regions: Readonly<Record<string, { readonly text: string; readonly links: ReadonlyArray<Link>; readonly cut?: true }>> };

export const extract = ({ page, kept, isDoubtful }: { readonly page: Page; readonly kept: number | undefined; readonly isDoubtful: boolean }): Extract => {
  const longest = 2048;
  const longestName = 200;
  const most = 500;
  const landing = location.href;
  const partsOf = (text: string) => text.split("/").filter((part) => part !== "");
  const decoded = (part: string) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return undefined;
    }
  };
  const fits = (pattern: string, pathname: string) => {
    const [wanted, given] = [partsOf(pattern), partsOf(pathname)];
    return wanted.length === given.length && wanted.every((part, index) => part === "*" || part === given[index]);
  };
  const idIn = (pattern: string, pathname: string) => {
    const [wanted, given] = [partsOf(pattern), partsOf(pathname)];
    if (given.length < wanted.length || !wanted.every((part, index) => part === "{id}" || part === given[index])) return undefined;
    const id = given[wanted.indexOf("{id}")];
    return id === undefined ? undefined : decoded(id);
  };
  const line = (text: string | null | undefined) => [...(text ?? "").replace(/\s+/gu, " ").trim()].slice(0, longestName).join("");
  const firstOf = (value: string | null) => {
    try {
      const list: unknown = JSON.parse(value ?? "");
      return Array.isArray(list) ? (typeof list[0] === "string" || typeof list[0] === "number" ? String(list[0]) : undefined) : (value ?? undefined);
    } catch {
      return value ?? undefined;
    }
  };
  const isId = (id: string | undefined): id is string => id !== undefined && id !== "" && id.length <= longestName;
  const isRendered = (element: Found): boolean => element.checkVisibility({ visibilityProperty: true }) || (getComputedStyle(element).display === "contents" && (element.parentElement === null || isRendered(element.parentElement)));
  const nameOf = (element: Found) => line(element.innerText) || line(element.getAttribute("aria-label"));
  if (!isDoubtful && (page.absent ?? []).some((sign) => "select" in sign && [...document.querySelectorAll(sign.select)].some(isRendered))) return { kind: "absent" };

  const outsideOf = (href: URL, unwrap: ReadonlyArray<{ readonly path: string; readonly query: string }>) => {
    const wrapped = href.origin === location.origin ? unwrap.find((wrapper) => fits(wrapper.path, href.pathname)) : undefined;
    const target = wrapped === undefined ? href : URL.parse(href.searchParams.get(wrapped.query) ?? "");
    return target !== null && target.protocol === "https:" && target.origin !== location.origin && target.href.length <= longest ? target.href : undefined;
  };
  const linkOf = (anchor: Found): Link | undefined => {
    if (!isRendered(anchor)) return undefined;
    const href = URL.parse(anchor.getAttribute("href") ?? "", landing);
    if (href === null) return undefined;
    const name = nameOf(anchor);
    for (const link of page.links ?? []) {
      if ("replies" in link || "attributes" in link || (link.select !== undefined && !anchor.matches(link.select))) continue;
      if ("outside" in link) {
        const url = outsideOf(href, link.outside.unwrap ?? []);
        if (url !== undefined) return { kind: link.kind, name, url };
        continue;
      }
      if (href.origin !== location.origin) continue;
      const id = link.query === undefined ? idIn(link.path, href.pathname) : fits(link.path, href.pathname) ? firstOf(href.searchParams.get(link.query)) : undefined;
      if (isId(id)) return { kind: link.kind, name, id };
    }
    return undefined;
  };
  const markedIn = (region: Found) =>
    (page.links ?? []).flatMap((link) => {
      if (!("attributes" in link)) return [];
      return [...region.querySelectorAll(link.select)].filter(isRendered).map((element) => {
        const ids = link.attributes.flatMap(({ name, after = "" }) => {
          const value = element.getAttribute(name) ?? "";
          const start = value.indexOf(after);
          const [id] = (start === -1 ? "" : value.slice(start + after.length)).match(after === "" ? /^[\w-]+$/u : /^[\w-]+/u) ?? [];
          return isId(id) ? [id] : [];
        });
        const marked: Link | undefined = ids[0] === undefined ? undefined : { kind: link.kind, name: nameOf(element), id: ids[0] };
        return [element, marked] as const;
      });
    });
  const linksIn = (region: Found, omitted: ReadonlyArray<Found>) => {
    const links = new Map<string, Link>();
    const anchors = [...region.querySelectorAll("a[href]")].map((anchor) => [anchor, linkOf(anchor)] as const);
    for (const [element, link] of [...anchors, ...markedIn(region)]) {
      if (link === undefined || omitted.some((part) => part.contains(element))) continue;
      const key = JSON.stringify([link.kind, link.id ?? link.url]);
      const held = links.get(key);
      if (held === undefined || held.name === "") links.set(key, link);
    }
    return [...links.values()];
  };
  const textOf = (region: Found, omit: ReadonlyArray<string>) => {
    if (omit.length === 0) return region.innerText ?? "";
    const before = document.adoptedStyleSheets;
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(omit.map((selector) => `${selector} { display: none !important; }`).join("\n"));
    document.adoptedStyleSheets = [...before, sheet];
    try {
      return region.innerText ?? "";
    } finally {
      document.adoptedStyleSheets = before;
    }
  };

  const placeOf = (element: Found): string => (element.parentElement === null ? ":root" : `${placeOf(element.parentElement)} > :nth-child(${[...element.parentElement.children].indexOf(element) + 1})`);
  const shown = page.entries === undefined || kept === undefined ? [] : [...document.querySelectorAll(page.entries.select)].filter((entry) => entry.checkVisibility() || getComputedStyle(entry).display === "contents");
  const last = shown.filter(({ textContent }) => (textContent ?? "").trim() !== "")[(kept ?? 0) - 1];
  const unseen = last === undefined ? [] : shown.slice(shown.indexOf(last) + 1).map(placeOf);

  const regions: Record<string, { text: string; links: ReadonlyArray<Link>; cut?: true }> = {};
  for (const [name, { select, omit: left = [], characters }] of Object.entries(page.regions)) {
    const omit = [...left, ...unseen];
    const region = document.querySelector(select);
    if (region === null) return { kind: "changed" };
    if (!isRendered(region)) continue;
    const omitted = omit.flatMap((selector) => [...region.querySelectorAll(selector)]);
    const text = textOf(region, omit).trim();
    const links = linksIn(region, omitted);
    const whole = [...text];
    regions[name] = { text: whole.slice(0, characters).join(""), links: links.slice(0, most), ...(whole.length > characters || links.length > most ? { cut: true } : {}) };
  }
  const fields = Object.fromEntries(
    Object.entries(page.fields ?? {}).flatMap(([name, select]) => {
      const element = document.querySelector(select);
      return element === null || !isRendered(element) ? [] : [[name, line(element.innerText)] as const];
    }),
  );
  return { kind: "read", fields, regions };
};

export const seeing = <I, O>(page: Page, run: (input: I) => O, input: I) => `"use strict"; ({ standing: (${standing.toString()})(${JSON.stringify(page)}), found: (${run.toString()})(${JSON.stringify(input)}) })`;
