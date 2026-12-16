import { DateTime, Effect, Result } from "effect";
import type { SessionRequest } from "../executor.ts";
import type { Budget, Journal } from "../journal.ts";
import { admitTask, type Balances, type Names, type Role, type Task } from "../limits.ts";
import type { Classes } from "../schedule.ts";
import { writeCall } from "./stand-in.ts";

const keyOf = (names: Names) => JSON.stringify([names.class, names.route]);

export const requestOf = (task: Task, role: Role): SessionRequest => ({ account: task.account, operation: `${role.class}.${role.route}`, method: "POST", url: `https://fixture.test/${role.route}` });

export const dispatchTask = <E>(journal: Journal, budget: Budget, task: Task, schedule: (classes: Classes) => Result.Result<unknown, E>) =>
  Effect.gen(function* () {
    const at = yield* DateTime.now;
    const first = yield* journal.balances(task.account, budget, task.roles[0]);
    const looked = yield* Effect.forEach(task.roles, (role) => Effect.map(journal.balances(task.account, budget, role), (balances) => [keyOf(role), balances] as const));
    const known = new Map<string, Balances>(looked);
    const decision = admitTask(task, {
      at,
      budget,
      schedule,
      balances: (names) => known.get(keyOf(names)) ?? first,
    });
    if (Result.isFailure(decision) || decision.success._tag === "Mirror") return { decision, calls: [] };
    const calls = yield* Effect.forEach(task.roles, (role) =>
      writeCall(
        journal,
        budget,
        {
          account: task.account,
          scope: "profile-1",
          tool: `${role.class}.${role.route}`,
          operation: `${role.class}.${role.route}`,
          effect: "write",
          origin: "https://fixture.test",
          class: role.class,
          route: role.route,
          weight: role.weight,
          requests: role.requests,
          identity: crypto.randomUUID(),
        },
        requestOf(task, role),
      ),
    );
    return { decision, calls };
  });
