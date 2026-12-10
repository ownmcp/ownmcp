import { describe, expect, test } from "bun:test";
import { intersect, intersectAll, union } from "./interval.ts";

describe("intervals", () => {
  test("unite sorted, overlapping and touching spans into one opening each", () => {
    expect(union([[30, 40], [0, 10], [10, 20], [5, 8], [25, 30], [50, 50]])).toEqual([[0, 20], [25, 40]]);
  });

  test("intersect to the shared overlaps, and spans that only touch share nothing", () => {
    expect(intersect([[0, 10], [20, 30]], [[5, 20], [25, 40]])).toEqual([[5, 10], [25, 30]]);
    expect(intersect([[0, 10]], [[10, 20]])).toEqual([]);
    expect(intersectAll([[[0, 100]], [[10, 20], [30, 40]], [[15, 35]]])).toEqual([[15, 20], [30, 35]]);
  });
});
