import type { Laid, Style } from "./drawn.ts";
import type { Box } from "./view.ts";

const largestIcon = 24;

const sources = ["background-image", "border-image-source", "mask-image", "-webkit-mask-box-image-source", "content"] as const satisfies ReadonlyArray<Style>;

const hasLength = (value: string) => /[1-9]/u.test(value);

const isPictured = (value: string) => value.includes("url(");

const isIconSize = (size: string) => {
  const lengths = /^([\d.]+)px ([\d.]+)px$/u.exec(size.trim())?.slice(1).map(Number);
  return lengths !== undefined && lengths.every((length) => length <= largestIcon);
};

const isIcon = (laid: Laid) => laid.style("background-size").split(",").every(isIconSize) && laid.style("background-repeat").split(",").every((repeat) => repeat.trim() === "no-repeat");

export const isSmall = ({ width, height }: Box) => width <= largestIcon && height <= largestIcon;

export const hasPicture = (laid: Laid, name: string) => {
  const drawing = sources.filter((source) => isPictured(laid.style(source)));
  return drawing.some((source) => source !== "background-image" || (name !== "html" && name !== "body" && !isIcon(laid)));
};

export const isPicturedListItem = (laid: Laid) => laid.style("display").includes("list-item") && isPictured(laid.style("list-style-image"));

export const isGlass = (laid: Laid) => isPictured(laid.style("backdrop-filter"));

const pictures = new Set(["applet", "canvas", "embed", "image", "img", "object", "video"]);

export const isPicture = (name: string, type: string | undefined) => pictures.has(name) || (name === "input" && type?.toLowerCase() === "image");

export const isOpen = (laid: Laid) => {
  const overflow = [laid.style("overflow-x"), laid.style("overflow-y")];
  return overflow.includes("visible") || (overflow.includes("clip") && hasLength(laid.style("overflow-clip-margin")));
};

export const isDrawnOutside = (laid: Laid, isOfPicture: boolean) =>
  (isPictured(laid.style("border-image-source")) && hasLength(laid.style("border-image-outset"))) || (isOfPicture && isOpen(laid) && (laid.style("object-fit") !== "fill" || laid.style("object-position").includes("px") || laid.style("object-view-box") !== "none"));
