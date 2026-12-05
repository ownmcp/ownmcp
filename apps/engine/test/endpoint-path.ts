import { Effect } from "effect";
import { endpoint } from "../src/endpoint.ts";

console.log((await Effect.runPromise(endpoint)).path);
