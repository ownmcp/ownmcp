const steps: ReadonlyArray<readonly [Intl.RelativeTimeFormatUnit, number]> = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];

const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

export const usedAgo = (usedAt: Date | undefined, now: Date) => {
  if (usedAt === undefined) return "Not used yet";
  const seconds = Math.max(0, (now.getTime() - usedAt.getTime()) / 1000);
  const [unit, size] = steps.find(([, size]) => seconds >= size) ?? ["minute", 60];
  return `Used ${relative.format(-Math.floor(seconds / size), unit)}`;
};
