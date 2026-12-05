import { Duration, Result, Schema } from "effect";

export class RetryAfterInvalid extends Schema.TaggedError<RetryAfterInvalid>()("RetryAfterInvalid", { value: Schema.String }) {}

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const month = months.join("|");
const day = "Mon|Tue|Wed|Thu|Fri|Sat|Sun";
const longDay = "Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday";
const time = String.raw`(\d{2}):(\d{2}):(\d{2})`;

const delaySeconds = /^\d+$/u;
const imfFixdate = new RegExp(String.raw`^(?:${day}), (\d{2}) (${month}) (\d{4}) ${time} GMT$`, "u");
const rfc850Date = new RegExp(String.raw`^(?:${longDay}), (\d{2})-(${month})-(\d{2}) ${time} GMT$`, "u");
const asctimeDate = new RegExp(String.raw`^(?:${day}) (${month}) ([ \d]\d) ${time} (\d{4})$`, "u");

interface Fields {
  readonly year: number;
  readonly month: string;
  readonly day: string;
  readonly hour: string;
  readonly minute: string;
  readonly second: string;
}

const instantOf = ({ year, month: name, day: text, hour, minute, second }: Fields): number | undefined => {
  const [monthIndex, dayOfMonth, hours, minutes, seconds] = [months.indexOf(name), Number(text), Number(hour), Number(minute), Number(second)];
  if (hours > 23 || minutes > 59 || seconds > 60) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, dayOfMonth);
  if (date.getUTCMonth() !== monthIndex || date.getUTCDate() !== dayOfMonth) return undefined;
  date.setUTCHours(hours, minutes, seconds, 0);
  return date.getTime();
};

const civilKey = (year: number, monthIndex: number, day: number, hours: number, minutes: number, seconds: number, millis = 0) =>
  (((((year * 12 + monthIndex) * 32 + day) * 24 + hours) * 60 + minutes) * 61 + seconds) * 1000 + millis;

const receiptRelative = (fields: Omit<Fields, "year">, twoDigits: number, receipt: number) => {
  const at = new Date(receipt);
  const receiptYear = at.getUTCFullYear();
  const receiptKey = (years: number) =>
    civilKey(receiptYear + years, at.getUTCMonth(), at.getUTCDate(), at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds(), at.getUTCMilliseconds());
  const [earliest, latest] = [receiptKey(-50), receiptKey(50)];
  const nearest = receiptYear - (receiptYear % 100) + twoDigits;
  const year = [nearest - 100, nearest, nearest + 100].find((candidate) => {
    const key = civilKey(candidate, months.indexOf(fields.month), Number(fields.day), Number(fields.hour), Number(fields.minute), Number(fields.second));
    return earliest < key && key <= latest;
  });
  return year === undefined ? undefined : instantOf({ ...fields, year });
};

const dateOf = (value: string, receipt: number): number | undefined => {
  const imf = imfFixdate.exec(value);
  if (imf !== null) {
    const [, dayText = "", name = "", year = "", hour = "", minute = "", second = ""] = imf;
    return instantOf({ year: Number(year), month: name, day: dayText, hour, minute, second });
  }
  const rfc850 = rfc850Date.exec(value);
  if (rfc850 !== null) {
    const [, dayText = "", name = "", year = "", hour = "", minute = "", second = ""] = rfc850;
    return receiptRelative({ month: name, day: dayText, hour, minute, second }, Number(year), receipt);
  }
  const asctime = asctimeDate.exec(value);
  if (asctime !== null) {
    const [, name = "", dayText = "", hour = "", minute = "", second = "", year = ""] = asctime;
    return instantOf({ year: Number(year), month: name, day: dayText.trim(), hour, minute, second });
  }
  return undefined;
};

export const retryAfter = (header: string, receipt: number): Result.Result<Duration.Duration, RetryAfterInvalid> => {
  const value = header.trim();
  if (delaySeconds.test(value)) {
    const millis = Number(value) * 1000;
    return Number.isSafeInteger(millis) ? Result.succeed(Duration.millis(millis)) : Result.fail(new RetryAfterInvalid({ value: header }));
  }
  const at = dateOf(value, receipt);
  return at === undefined ? Result.fail(new RetryAfterInvalid({ value: header })) : Result.succeed(Duration.millis(Math.max(0, at - receipt)));
};
