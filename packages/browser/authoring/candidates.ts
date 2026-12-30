import type { RedactedText } from "@ownmcp.dev/core/redact";
import type { Evidence } from "./attribution.ts";
import type { Observation } from "./observation.ts";

export interface Candidate {
  readonly reference: number;
  readonly evidence: Evidence;
  readonly method: RedactedText;
  readonly path?: string;
  readonly positions?: number;
}

const segmentOf = (segment: string) => (/^\d[\d-]*$/u.test(segment) ? ":n" : segment.replace(/\[value:[a-z]+(?::\d+)?\]/gu, ":id"));

export const pathTemplateOf = (address: RedactedText): string => {
  const [place = "", query] = address.split("?", 2);
  const path = place
    .replace(/^[a-z][a-z\d+.-]*:\/\/[^/]*/iu, "")
    .split("/")
    .map(segmentOf)
    .join("/");
  const names = query === undefined ? [] : [...new Set(query.split("&").map((pair) => pair.split("=")[0] ?? ""))].toSorted();
  return `${path === "" ? "/" : path}${names.length === 0 ? "" : `?${names.join("&")}`}`;
};

export const candidateOf = ({ reference, evidence, method, address, positions }: Observation): Candidate => ({
  reference,
  evidence,
  method,
  ...(address === null ? {} : { path: pathTemplateOf(address) }),
  ...(positions === undefined ? {} : { positions }),
});
