import { processSingleton } from './process-singleton';

/**
 * Per-session work that teardown (or Stop) must be able to abort, shared across
 * bundles through {@link processSingleton}.
 */
export function abortRegistry(key: string) {
  const runs = processSingleton(key, () => new Map<string, Set<AbortController>>());
  return {
    /** Track a new run; call the returned function when it ends. */
    start(sessionId: string): { controller: AbortController; end: () => void } {
      const controller = new AbortController();
      const set = runs.get(sessionId) ?? new Set();
      runs.set(sessionId, set.add(controller));
      return {
        controller,
        end: () => {
          set.delete(controller);
          if (set.size === 0 && runs.get(sessionId) === set) runs.delete(sessionId);
        },
      };
    },
    has(sessionId: string): boolean {
      return (runs.get(sessionId)?.size ?? 0) > 0;
    },
    abortAll(sessionId: string): void {
      for (const controller of runs.get(sessionId) ?? []) controller.abort();
    },
  };
}
