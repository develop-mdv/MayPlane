'use client';

// A stream is scoped to one authenticated workspace. Events carry no chat
// content. Reconcile on reconnect, tab activation and occasional safety reads.
export function createPanelFeed(setReconnecting: (value: boolean) => void) {
  const listeners = new Set<(topics?: string[]) => void>();
  const delayed = new Set<() => void>();
  let online = false;
  // Retrying reads must not replace the login, clear chat caches, or replay
  // actions. Several stalled reads share one indicator until all have settled.
  function retry() {
    for (const read of delayed) read();
  }
  function start() {
    let source: EventSource | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout>;
    let watchdog: ReturnType<typeof setTimeout>;
    let stopped = false;
    let attempt = 0;
    let disconnected = false;
    const notify = (topics?: string[]) => listeners.forEach((f) => f(topics));
    function reconnect() {
      if (stopped) return;
      clearTimeout(watchdog);
      source?.close();
      online = false;
      disconnected = true;
      notify([]);
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(
        connect,
        Math.min(30000, 2000 * 2 ** Math.min(4, attempt++)),
      );
    }
    function alive() {
      clearTimeout(watchdog);
      watchdog = setTimeout(reconnect, 50000);
    }
    function connect() {
      if (stopped || typeof EventSource === 'undefined') return;
      source = new EventSource('/api/events');
      alive();
      source.onopen = () => {
        online = true;
        attempt = 0;
        alive();
        notify(disconnected ? undefined : []);
        disconnected = false;
      };
      source.onmessage = (e) => {
        alive();
        const topics = JSON.parse(e.data);
        if (Array.isArray(topics)) notify(topics);
      };
      source.addEventListener('ping', alive);
      source.onerror = reconnect;
    }
    const resume = () => {
      if (!document.hidden) notify();
    };
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('pageshow', resume);
    connect();
    return () => {
      stopped = true;
      online = false;
      clearTimeout(reconnectTimer);
      clearTimeout(watchdog);
      source?.close();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('pageshow', resume);
    };
  }

  function watch(
    topic: string,
    read: (signal: AbortSignal, topics?: string[]) => Promise<void>,
    setError: (message: string) => void,
    fallback: number,
  ) {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let warning: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let loading = false;
    let queued = false;
    function retryRead() {
      if (!loading) void run();
    }
    function clearWarning() {
      clearTimeout(warning);
      warning = undefined;
      if (delayed.delete(retryRead) && !delayed.size) setReconnecting(false);
    }
    function schedule() {
      clearTimeout(timer);
      if (signal.aborted || loading) return;
      const delay = failures
        ? Math.min(10000, 1000 * 2 ** Math.min(failures - 1, 4))
        : online
          ? 90000
          : document.hidden
            ? 30000
            : fallback;
      timer = setTimeout(run, delay);
    }
    async function run(topics?: string[]) {
      if (signal.aborted) return;
      if (loading) {
        queued = true;
        return;
      }
      // The hub drives reply and approval notifications even in hidden tabs.
      if (document.hidden && topic !== 'hub' && !failures) return schedule();
      loading = true;
      clearTimeout(timer);
      warning ??= setTimeout(() => {
        if (signal.aborted) return;
        delayed.add(retryRead);
        if (delayed.size === 1) setReconnecting(true);
      }, 12000);
      try {
        await read(signal, topics);
        if (signal.aborted) return;
        clearWarning();
        failures = 0;
        setError('');
      } catch (e) {
        if (signal.aborted) return;
        failures++;
        const status = (e as { status?: number }).status;
        if (
          status &&
          status >= 400 &&
          status < 500 &&
          ![401, 408, 429].includes(status)
        ) {
          clearWarning();
          setError((e as Error).message);
        }
      } finally {
        loading = false;
        const again = queued && !failures;
        queued = false;
        if (again) void run();
        else schedule();
      }
    }
    function receive(topics?: string[]) {
      if (topics?.length === 0) schedule();
      else if (!topics) void run();
      else if (
        !failures &&
        (topics.includes(topic) ||
          (topic === 'hub' &&
            !document.hidden &&
            topics.some((t) => t.startsWith('service:'))))
      )
        void run(topics);
    }
    listeners.add(receive);
    void run();
    return () => {
      listeners.delete(receive);
      controller.abort();
      clearTimeout(timer);
      clearWarning();
    };
  }
  return { start, watch, retry };
}
