import { useCallback, useEffect, useRef, useState } from "react";

/** Track brief completion flashes independently for each field or worktree. */
export function useAiFlash() {
  const [flashing, setFlashing] = useState<ReadonlySet<string>>(new Set());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const clear = useCallback((key: string) => {
    clearTimeout(timers.current.get(key));
    timers.current.delete(key);
    setFlashing((previous) => {
      const next = new Set(previous);
      next.delete(key);
      return next;
    });
  }, []);
  const flash = useCallback(
    (key: string) => {
      clearTimeout(timers.current.get(key));
      setFlashing((previous) => new Set([...previous, key]));
      timers.current.set(
        key,
        setTimeout(() => clear(key), 1500),
      );
    },
    [clear],
  );
  useEffect(() => {
    const active = timers.current;
    return () => {
      for (const timer of active.values()) clearTimeout(timer);
    };
  }, []);
  return { flashing, flash, clear };
}
