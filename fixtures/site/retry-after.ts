export const retryAfterForms = ["seconds", "imf-fixdate", "rfc850", "asctime"] as const;

export type RetryAfterForm = (typeof retryAfterForms)[number];

export const isRetryAfterForm = (value: string): value is RetryAfterForm => retryAfterForms.some((form) => form === value);

export const retryAfterSeconds = 120;

const part = (at: Date, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).format(at);

const pad = (value: number, fill: string) => String(value).padStart(2, fill);

export const retryAfter = (form: RetryAfterForm, now: number): string => {
  if (form === "seconds") return String(retryAfterSeconds);
  const at = new Date(Math.floor(now / 1000) * 1000 + retryAfterSeconds * 1000);
  const weekday = part(at, { weekday: "long" });
  const month = part(at, { month: "short" });
  const time = [at.getUTCHours(), at.getUTCMinutes(), at.getUTCSeconds()].map((value) => pad(value, "0")).join(":");
  switch (form) {
    case "imf-fixdate":
      return `${weekday.slice(0, 3)}, ${pad(at.getUTCDate(), "0")} ${month} ${at.getUTCFullYear()} ${time} GMT`;
    case "rfc850":
      return `${weekday}, ${pad(at.getUTCDate(), "0")}-${month}-${pad(at.getUTCFullYear() % 100, "0")} ${time} GMT`;
    case "asctime":
      return `${weekday.slice(0, 3)} ${month} ${pad(at.getUTCDate(), " ")} ${time} ${at.getUTCFullYear()}`;
  }
};
