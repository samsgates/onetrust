import { useCallback, useEffect, useRef, useState } from 'react';
import { get } from './api';

/** Fetch a JSON resource; reload() refetches. Cancels in-flight requests on change or unmount. */
export function useApi<T = any>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState<boolean>(!!path);
  const seq = useRef(0);
  const ctrlRef = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    ctrlRef.current?.abort();
    if (!path) { setLoading(false); return; }
    const my = ++seq.current;
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    setLoading(true);
    try {
      const d = await get<T>(path, ctrl.signal);
      if (my === seq.current) { setData(d); setError(null); }
    } catch (e: any) {
      if (e?.name === 'AbortError') return;
      if (my === seq.current) setError(e as Error);
    } finally {
      if (my === seq.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, ...deps]);
  useEffect(() => {
    void load();
    return () => { ctrlRef.current?.abort(); };
  }, [load]);
  return { data, error, loading, reload: load, setData };
}

/** Debounce rapidly changing input values (e.g. search boxes) before hitting the API. */
export function useDebouncedValue<T>(value: T, delayMs = 250): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(t);
  }, [value, delayMs]);
  return debounced;
}
