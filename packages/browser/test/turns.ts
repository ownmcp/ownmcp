const shortest = 4;

const shareOf = async (work: () => Promise<unknown>) => {
  const blocks: Array<number> = [];
  let [last, isWorking] = [performance.now(), true];
  const ends = () => {
    const now = performance.now();
    if (now - last >= shortest) blocks.push(now - last);
    last = now;
  };
  const tick = () => {
    ends();
    if (isWorking) setImmediate(tick);
  };
  setImmediate(tick);
  await work();
  isWorking = false;
  ends();
  return Math.max(0, ...blocks) / blocks.reduce((sum, block) => sum + block, 1);
};

export const longestTurn = async (work: () => Promise<unknown>, enough: number, attempts = 5) => {
  let least = 1;
  for (let attempt = 0; attempt < attempts && least >= enough; attempt += 1) least = Math.min(least, await shareOf(work));
  return least;
};
