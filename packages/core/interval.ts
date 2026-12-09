export type Interval = readonly [start: number, end: number];

const byStart = (left: Interval, right: Interval) => left[0] - right[0] || left[1] - right[1];

export const union = (intervals: Iterable<Interval>): ReadonlyArray<Interval> =>
  [...intervals]
    .filter(([start, end]) => start < end)
    .sort(byStart)
    .reduce<Array<Interval>>((merged, interval) => {
      const last = merged.at(-1);
      if (last !== undefined && interval[0] <= last[1]) merged[merged.length - 1] = [last[0], Math.max(last[1], interval[1])];
      else merged.push(interval);
      return merged;
    }, []);

export const intersect = (left: ReadonlyArray<Interval>, right: ReadonlyArray<Interval>): ReadonlyArray<Interval> => {
  const shared: Array<Interval> = [];
  let i = 0;
  let j = 0;
  for (let l = left[i], r = right[j]; l !== undefined && r !== undefined; l = left[i], r = right[j]) {
    const start = Math.max(l[0], r[0]);
    const end = Math.min(l[1], r[1]);
    if (start < end) shared.push([start, end]);
    if (l[1] < r[1]) i += 1;
    else j += 1;
  }
  return shared;
};

export const intersectAll = ([first, ...rest]: ReadonlyArray<ReadonlyArray<Interval>>): ReadonlyArray<Interval> => rest.reduce(intersect, first ?? []);
