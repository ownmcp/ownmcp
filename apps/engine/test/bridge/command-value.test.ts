import { test } from "bun:test";
import { ada, canary, pin, seesRows, secretBytes, typesName, typesPin } from "./command-place.ts";

test("the compiled command reads the value of a step by its kind and the terminal", () =>
  seesRows({
    "S1": { step: "name", from: typesName, exit: 0, taken: ada },
    "S2": { step: "name", input: "-", from: typesName, exit: 0, taken: ada },
    "S3": { step: "name", from: { pipe: "Ada\nBob\n" }, exit: 0, taken: ada, left: 4 },
    "S4 empty": { step: "name", from: { pipe: "" }, exit: 7, left: 0 },
    "S4 closed": { step: "name", from: "closed", exit: 7 },
    "S5": { step: "name", input: "-", from: { pipe: "" }, exit: 7, left: 0 },
    "S6 input": { step: "pin", from: typesPin, exit: 0, taken: pin },
    "S6 unlock": { step: "unlock", from: typesPin, exit: 0, taken: pin },
    "S7": { step: "pin", input: "-", from: typesPin, exit: 0, taken: pin },
    "S7 unlock": { step: "unlock", input: "-", from: typesPin, exit: 0, taken: pin },
    "S8 pipe": { step: "pin", from: { pipe: `${canary}\n` }, exit: 7, left: secretBytes },
    "S8 closed": { step: "unlock", from: "closed", exit: 7 },
    "S9": { step: "pin", input: "-", from: { pipe: "" }, exit: 7, left: 0 },
    "S10": { step: "name", input: "file", from: typesName, exit: 0, taken: ada },
    "S11": { step: "pin", input: "file", from: typesPin, exit: 0, taken: pin },
    "S12": { step: "name", input: "file", from: { pipe: "Ada\nBob\n" }, exit: 0, taken: ada, left: 4 },
    "S13 empty": { step: "name", input: "file", from: { pipe: "" }, exit: 7, left: 0 },
    "S13 closed": { step: "name", input: "file", from: "closed", exit: 7 },
    "S14 pipe": { step: "pin", input: "file", from: { pipe: `${canary}\n` }, exit: 7, left: secretBytes },
    "S14 closed": { step: "unlock", input: "file", from: "closed", exit: 7 },
  }), 120_000);
