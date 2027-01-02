import type { Element } from "@ownmcp.dev/format/change";

type Box = { readonly left: number; readonly top: number; readonly width: number; readonly height: number };

export interface Root {
  readonly querySelectorAll: (selector: string) => Iterable<Found>;
  readonly elementFromPoint: (x: number, y: number) => Found | null;
  readonly activeElement: Found | null;
  readonly host?: Found;
}

export interface Found extends Pick<Root, "querySelectorAll"> {
  readonly innerText?: string;
  readonly textContent: string | null;
  readonly parentNode: Found | null;
  readonly previousElementSibling: Found | null;
  readonly nextElementSibling: Found | null;
  readonly host?: Found;
  readonly shadowRoot: Root | null;
  readonly getAttribute: (name: string) => string | null;
  readonly getBoundingClientRect: () => Box;
  readonly checkVisibility: (options?: { readonly visibilityProperty: true; readonly opacityProperty: true }) => boolean;
  readonly scrollIntoView: (options: { readonly block: "center"; readonly behavior: "instant" }) => void;
  readonly contains: (other: Found) => boolean;
  readonly matches?: (selector: string) => boolean;
}

export const sight = () => {
  const collapsed = (text: string | null | undefined) => (text ?? "").replace(/\s+/gu, " ").trim();
  const isSeen = (element: Found) => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  };
  const fits = (element: Found, { select, text }: Element) => element.matches?.(select) === true && (text === undefined || [element.innerText, element.textContent].some((own) => text.some((one) => collapsed(one) === collapsed(own))));
  const seenIn = (root: Pick<Root, "querySelectorAll">, element: Element) => [...root.querySelectorAll(element.select)].filter((found) => fits(found, element) && isSeen(found));
  const rootsIn = <From extends Pick<Root, "querySelectorAll">>(root: From): ReadonlyArray<From | Root> => [root, ...[...root.querySelectorAll("*")].flatMap(({ shadowRoot }) => (shadowRoot === null ? [] : rootsIn(shadowRoot)))];
  const around = (element: Found | null): ReadonlyArray<Found> => (element === null ? [] : [element, ...around(element.parentNode ?? element.host ?? null)]);
  const hitAt = (root: Root, x: number, y: number): Found | null => {
    const hit = root.elementFromPoint(x, y);
    return hit === null || hit.shadowRoot === null ? hit : (hitAt(hit.shadowRoot, x, y) ?? hit);
  };
  return { around, collapsed, fits, hitAt, isSeen, rootsIn, seenIn };
};

export type Sight = ReturnType<typeof sight>;
