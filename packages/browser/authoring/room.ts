export interface Room {
  readonly take: (size: number) => boolean;
  readonly used: () => number;
  readonly clear: () => void;
}

export const makeRoom = (limit: number): Room => {
  let used = 0;
  return {
    take: (size) => {
      if (used + size > limit) return false;
      used += size;
      return true;
    },
    used: () => used,
    clear: () => {
      used = 0;
    },
  };
};
