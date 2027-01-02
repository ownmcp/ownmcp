const longestLife = 400 * 24 * 60 * 60 * 1000;

const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const betweenParts = /[\t !-/;-@[-`{-~]+/u;

const fullYear = (year: number) => (year < 70 ? year + 2000 : year < 100 ? year + 1900 : year);

const dateIn = (text: string): number | undefined => {
  const parts = text.split(betweenParts);
  const month = parts.map((part) => months.indexOf(part.slice(0, 3).toLowerCase())).find((at) => at >= 0);
  const [, ...clock] = parts.map((part) => /^(\d{1,2}):(\d{1,2}):(\d{1,2})/u.exec(part)).find((found) => found !== null) ?? [];
  const numbers = parts.filter((part) => /^\d[^:]*$/u.test(part));
  const dayAt = numbers.findIndex((part) => part.length <= 2);
  const [day, year] = [numbers[dayAt], numbers.find((part, at) => at !== dayAt && part.length <= 5)].map((part) => Number.parseInt(part ?? "", 10));
  const [hour, minute, second] = clock.map(Number);
  if (month === undefined || day === undefined || year === undefined || hour === undefined || minute === undefined || second === undefined) return undefined;
  const wanted = [fullYear(year), month, day, hour, minute, second] as const;
  const date = new Date(Date.UTC(...wanted));
  const read = [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()];
  return wanted.every((part, at) => part === read[at]) ? date.getTime() : undefined;
};

export const serverTimeOf = (headers: Readonly<Record<string, string>>) => dateIn(Object.entries(headers).find(([name]) => name.toLowerCase() === "date")?.[1] ?? "");

export const expiryOf = (attributes: ReadonlyMap<string, string>, now: number, server: number): number | undefined => {
  const age = attributes.get("max-age") ?? "";
  const date = dateIn(attributes.get("expires") ?? "");
  const until = /^-?\d+$/u.test(age) ? now + Number(age) * 1000 : date === undefined ? undefined : date + now - server;
  return until === undefined ? undefined : Math.min(until, now + longestLife);
};
