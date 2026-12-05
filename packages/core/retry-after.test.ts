import { describe, expect, test } from "bun:test";
import { Duration, Result } from "effect";
import { retryAfter } from "./retry-after.ts";

const waitOf = (header: string, receipt: string) => {
  const result = retryAfter(header, Date.parse(receipt));
  return Result.isSuccess(result) ? Duration.toMillis(result.success) : result.failure._tag;
};

describe("retryAfter", () => {
  test("reads whole seconds and the three HTTP date formats on a fixed receipt clock", () => {
    expect(waitOf("120", "2010-01-01T00:00:00Z")).toBe(120_000);
    expect(waitOf(" 0 ", "2010-01-01T00:00:00Z")).toBe(0);
    expect(waitOf("Sun, 06 Nov 1994 08:49:37 GMT", "1994-11-06T08:49:00Z")).toBe(37_000);
    expect(waitOf("Sunday, 06-Nov-94 08:49:37 GMT", "1994-11-06T08:49:00Z")).toBe(37_000);
    expect(waitOf("Sun Nov  6 08:49:37 1994", "1994-11-06T08:49:00Z")).toBe(37_000);
  });

  test("resolves an RFC 850 two-digit year relative to the receipt time", () => {
    expect(waitOf("Wednesday, 01-Jan-69 00:00:00 GMT", "2010-01-01T00:00:00Z")).toBe(0);
    expect(waitOf("Tuesday, 01-Jan-30 00:00:00 GMT", "2010-01-01T00:00:00Z")).toBe(Date.UTC(2030, 0, 1) - Date.UTC(2010, 0, 1));
    expect(waitOf("Monday, 01-Jan-05 00:00:00 GMT", "2099-01-01T00:00:00Z")).toBe(Date.UTC(2105, 0, 1) - Date.UTC(2099, 0, 1));
    expect(waitOf("Tuesday, 29-Feb-00 00:00:00 GMT", "1999-01-01T00:00:00Z")).toBe(Date.UTC(2000, 1, 29) - Date.UTC(1999, 0, 1));
    expect(waitOf("Thursday, 29-Feb-00 00:00:00 GMT", "1940-01-01T00:00:00Z")).toBe("RetryAfterInvalid");
    expect(waitOf("Tuesday, 29-Feb-00 12:00:00 GMT", "1950-03-01T00:00:00Z")).toBe(Date.UTC(2000, 1, 29, 12) - Date.UTC(1950, 2, 1));
    expect(waitOf("Wednesday, 01-Mar-00 00:00:00 GMT", "1950-03-01T00:00:00Z")).toBe(Date.UTC(2000, 2, 1) - Date.UTC(1950, 2, 1));
    expect(waitOf("Wednesday, 01-Mar-00 00:00:01 GMT", "1950-03-01T00:00:00Z")).toBe(0);
  });

  test("waits zero for a date in the past", () => {
    expect(waitOf("Sun, 06 Nov 1994 08:49:37 GMT", "2010-01-01T00:00:00Z")).toBe(0);
  });

  test("refuses a value outside the grammar or the calendar", () => {
    for (const header of ["1.5", "-1", "9".repeat(20), "", "Sun, 31 Feb 1994 08:49:37 GMT", "Sun, 06 Nov 1994 24:00:00 GMT", "Sun, 06 Nov 94 08:49:37 GMT", "Sunday, 06-Nov-1994 08:49:37 GMT", "tomorrow"]) {
      expect(waitOf(header, "2010-01-01T00:00:00Z")).toBe("RetryAfterInvalid");
    }
  });
});
