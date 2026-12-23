/**
 * Guards an async UI action against overlapping submissions before React has
 * re-rendered disabled buttons.
 */
export function createSingleFlight() {
  let active = false;
  return {
    get active(): boolean {
      return active;
    },
    async run<T>(task: () => Promise<T>): Promise<T | null> {
      if (active) return null;
      active = true;
      try {
        return await task();
      } finally {
        active = false;
      }
    },
  };
}
