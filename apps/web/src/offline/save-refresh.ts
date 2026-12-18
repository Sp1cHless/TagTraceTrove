/** Merge a burst of successful online writes without starving a long editing session. */
export function createSaveRefresh(refresh: () => void) {
  let idle: ReturnType<typeof setTimeout> | undefined;
  let limit: ReturnType<typeof setTimeout> | undefined;
  function cancel() {
    clearTimeout(idle);
    clearTimeout(limit);
    idle = limit = undefined;
  }
  function flush() {
    cancel();
    refresh();
  }
  function postpone() {
    clearTimeout(idle);
    idle = setTimeout(flush, 1800);
  }
  return {
    cancel,
    interact() {
      if (limit !== undefined) postpone();
    },
    waiting: () => limit !== undefined,
    schedule() {
      postpone();
      limit ??= setTimeout(flush, 8000);
    },
  };
}
