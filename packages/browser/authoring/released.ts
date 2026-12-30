import type { Range } from "@ownmcp.dev/core/redact";

const places: Readonly<Record<string, RegExp>> = {
  "Apollo": /"persistedQuery"\s*:\s*\{[^{}]{0,256}?"sha256Hash"\s*:\s*"([\da-f]{64})"/dgu,
  "X": /(?:"queryId"\s*:\s*"|[?&]queryId=)([\w.-]{8,128})(?![\w.-])/dgu,
  "Next.js": /(?:\/_next\/data\/|"buildId"\s*:\s*")([\w-]{8,64})(?=[/"])/dgu,
};

export const releasedIn = (text: string, also: ReadonlyArray<RegExp>): ReadonlyArray<Range> =>
  [...Object.values(places), ...also].flatMap((values) =>
    [...text.matchAll(values)].flatMap(({ indices }) => {
      const [start, end] = indices?.[1] ?? [0, 0];
      return end > start ? [{ start, end }] : [];
    }),
  );

const headers: Readonly<Record<string, RegExp>> = { "next-action": /^[\da-f]{40,42}$/u };

export const isReleasedHeader = (name: string, value: string) => headers[name.toLowerCase()]?.test(value) === true;
