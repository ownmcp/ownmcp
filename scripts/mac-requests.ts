import { field, isObject } from "./github.ts";

const macRequests: readonly string[] = ["platform", "platform 2", "platform 3"].map((call) => `${call} / platform macos-latest`);
const leaveStep = "Leave the test to the first Mac";
const takeStep = "Take the browser suites";
export const macRecorder = "platform / recorder macos-latest";
const recorderSuite = "Test the browser runner against the fixture site";
const everySuite: readonly string[] = ["Test the browser supervisor against Google Chrome Stable", "Test the Chrome executor against the fixture site", recorderSuite, "Test the page reader against the fixture site", "Test one Chrome per account against the fixture site"];

const suitesIn = (jobs: readonly unknown[]): readonly string[] => (jobs.some((job) => field(job, "name") === macRecorder && field(job, "conclusion") !== "skipped") ? everySuite.filter((suite) => suite !== recorderSuite) : everySuite);

const isRequest = (job: unknown): boolean => macRequests.includes(String(field(job, "name")));

const neverStarted = (job: unknown, steps: readonly unknown[]): boolean => field(job, "conclusion") === "cancelled" && steps.length === 0;

const leftTheTest = (job: unknown, steps: readonly unknown[]): boolean => {
  const left = steps.findIndex((step) => field(step, "name") === leaveStep);
  return (
    field(job, "conclusion") === "failure" &&
    left >= 0 &&
    steps.every((step, index) => {
      const [name, conclusion] = [field(step, "name"), field(step, "conclusion")];
      if (index === left) return conclusion === "failure";
      return index < left ? name === "Set up job" && conclusion === "success" : conclusion === "skipped" || name === "Complete job";
    })
  );
};

const copiedFromEarlierAttempt = (job: unknown, steps: readonly unknown[]): boolean => neverStarted(job, steps) && Date.parse(String(field(job, "completed_at"))) < Date.parse(String(field(job, "started_at")));

export const withoutSurplus = (jobs: readonly unknown[]): readonly unknown[] =>
  jobs.filter((job) => {
    const steps = field(job, "steps");
    return !(isRequest(job) && Array.isArray(steps) && (leftTheTest(job, steps) || copiedFromEarlierAttempt(job, steps)));
  });

const tested = (job: unknown): boolean => {
  const steps = field(job, "steps");
  return !Array.isArray(steps) || !(neverStarted(job, steps) || leftTheTest(job, steps));
};

const succeeded = (job: unknown): boolean => field(job, "conclusion") === "success";

const stepEnded = (job: unknown, name: string, conclusion: string): boolean => {
  const steps = field(job, "steps");
  return Array.isArray(steps) && steps.some((step) => field(step, "name") === name && field(step, "conclusion") === conclusion);
};

const suitesEnded = (suites: readonly string[], job: unknown, conclusion: string): boolean => suites.every((suite) => stepEnded(job, suite, conclusion));

const tookTheSuites = (job: unknown): boolean => stepEnded(job, takeStep, "success");

const greenInPart = (suites: readonly string[], job: unknown): boolean => succeeded(job) && (tookTheSuites(job) || suites.some((suite) => stepEnded(job, suite, "skipped")));

const later = (key: string, ...jobs: readonly unknown[]): unknown => jobs.map((job) => field(job, key)).toSorted().at(-1);

const proof = (suites: readonly string[], results: readonly unknown[]): unknown => {
  const whole = results.find((job) => !tookTheSuites(job) && suitesEnded(suites, job, "success"));
  if (whole !== undefined) return whole;
  const rest = results.find((job) => !tookTheSuites(job) && suitesEnded(suites, job, "skipped"));
  const taken = results.find((job) => tookTheSuites(job) && suitesEnded(suites, job, "success"));
  return isObject(rest) && taken !== undefined ? { ...rest, started_at: later("started_at", rest, taken), completed_at: later("completed_at", rest, taken) } : undefined;
};

export const testedOnce = (jobs: readonly unknown[]): readonly unknown[] => {
  const requests = jobs.filter(isRequest);
  const suites = suitesIn(jobs);
  if (requests.length < 2 || new Set(requests.map((job) => field(job, "name"))).size < requests.length) return jobs.filter((job) => !(isRequest(job) && greenInPart(suites, job)));
  const results = requests.filter(tested);
  const result = results.find((job) => !succeeded(job)) ?? proof(suites, results);
  return [...jobs.filter((job) => !isRequest(job)), ...(isObject(result) ? [{ ...result, name: macRequests[0] }] : [])];
};

export const stillWanted = (lost: readonly unknown[], jobs: readonly unknown[]): readonly unknown[] => (testedOnce(jobs).some((job) => isRequest(job) && succeeded(job)) ? lost.filter((job) => !isRequest(job)) : lost);
