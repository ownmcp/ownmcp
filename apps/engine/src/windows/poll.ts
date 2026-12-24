export const pollInterval = 5;

type Operation = { readonly check: () => boolean; readonly failed: () => void };

const operations = new Set<Operation>();
let poller: ReturnType<typeof setInterval> | undefined;

const settled = ({ check, failed }: Operation) => {
  try {
    return check();
  } catch {
    failed();
    return true;
  }
};

const tick = () => {
  for (const operation of operations) if (settled(operation)) operations.delete(operation);
  if (operations.size === 0 && poller !== undefined) {
    clearInterval(poller);
    poller = undefined;
  }
};

export const poll = (check: () => boolean, failed: () => void) => {
  operations.add({ check, failed });
  poller ??= setInterval(tick, pollInterval);
};
