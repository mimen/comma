import { useSyncExternalStore, type ComponentType, type JSX, type ReactNode } from "react";
import { Platform } from "react-native";

import { CenteredSpinner, ErrorState } from "@/components/empty-state";
import { askAnew } from "@/lib/web-router/async-require";

/** How long the page before it may stay on screen while a page's code is on its way. */
const HOLD_MS = 1000;
/** This long after a press the code counts as not reached. If it comes later, the next press shows it at once. */
const SILENT_MS = 10_000;
/** How async-require.web.ts begins its error for a file that couldn't be reached. */
const NOT_REACHED = "Failed to load chunk";

/** What has come of asking for a surface's code: the code, what went wrong, or neither yet. Both when it came too late. */
interface Code<P> {
  readonly Component?: ComponentType<P>;
  readonly error?: string;
}
/** On its way, for so short a time that the page before it may stay. */
export const COMING: { readonly Component?: undefined } = {};
/** Still on its way. */
const LATE: typeof COMING = {};

type Load<P> = () => Promise<ComponentType<P>>;

// The components here and the ones that stand around a page opt out of the React Compiler ("use no memo"). They draw a
// handful of times, and what it would remember for them is 300 bytes of every first visit.

export function afterFirstPaint(run: () => void): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(run, 0)));
  } else {
    setTimeout(run, 0);
  }
}

/**
 * The code behind one surface, in web chunks of its own. A plain state update shows it once it is there, not Suspense: a
 * lazy boundary inside an overlay portal stayed on its fallback after another lazy surface had loaded.
 */
function codeOf<P extends object>(load: Load<P>, onLoadError?: () => void, waitForPaint = false) {
  let code: Code<P> = COMING;
  let waiting: Promise<ComponentType<P>> | null = null;
  let failed = false;
  const listeners = new Set<() => void>();
  const set = (next: Code<P>): void => {
    code = next;
    for (const listener of listeners) listener();
  };
  /** Asks for the code before anybody waits for it. */
  const preload = (): Promise<ComponentType<P>> => load().then((Component) => {
    if (!code.Component) set({ ...code, Component });
    return Component;
  });
  /** Somebody pressed for the code. Every press until it came or failed is part of the first; the one after a failure asks anew. */
  const demand = (): Promise<ComponentType<P>> => {
    if (code.Component) return Promise.resolve(code.Component);
    if (failed) askAnew();
    failed = false;
    return (waiting ??= Promise.race([
      preload(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(NOT_REACHED)), SILENT_MS)),
    ]).catch((error: unknown) => {
      failed = true;
      throw error;
    }).finally(() => {
      waiting = null;
    }));
  };
  const start = (): void => {
    const { Component, error } = code;
    if (error) set(Component ? { Component } : COMING);
    if (Component) return;
    setTimeout(() => {
      if (code === COMING) set(LATE);
    }, HOLD_MS);
    demand().catch((reason: unknown) => {
      if (code.Component || !listeners.size) return;
      set({ error: String(reason) });
      onLoadError?.();
    });
  };
  /** Hears of changes without asking for the code. */
  const listen = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      // Nobody looks at it any more, so the next to open it starts afresh.
      if (!listeners.size) code = code.Component ? { Component: code.Component } : COMING;
    };
  };
  const subscribe = (listener: () => void): (() => void) => {
    const stop = listen(listener);
    if (waitForPaint) afterFirstPaint(() => { preload().catch(() => undefined); });
    else start();
    return stop;
  };
  return { get: () => code, demand, listen, preload, start, subscribe };
}

/** A row, picker or overlay: it keeps showing `Fallback` until its code is there, also when that fails. */
export function deferred<P extends object>(load: Load<P>, Fallback: (props: P) => JSX.Element, onLoadError?: () => void, waitForPaint = false) {
  const { get, demand, preload, subscribe } = codeOf(load, onLoadError, waitForPaint);
  function Deferred(props: P): JSX.Element {
    "use no memo";
    const Shown = useSyncExternalStore(subscribe, get, get).Component ?? Fallback;
    return <Shown {...props} />;
  }
  return Object.assign(Deferred, { demand, preload });
}

/** Where a page says what it has to say before its code is there. */
type Place<P> = (props: P & { readonly children: ReactNode; readonly failed: boolean }) => JSX.Element;

/**
 * A page or pane. Until its code is there its place is empty, then has a spinner, and says so when the code doesn't
 * come, with a way to load it. `Place` draws what stands around that place and comes with the same code.
 */
export function page<P extends object>(load: Load<P>, Place: Place<P> = ({ children }) => <>{children}</>) {
  const { get, listen, preload, start, subscribe } = codeOf(load);
  function Page(props: P): JSX.Element {
    "use no memo";
    const { Component, error } = useSyncExternalStore(subscribe, get, get);
    if (Component && !error) return <Component {...props} />;
    // If the file came and the page still isn't there, a release took the file away: the server answers a path it
    // doesn't know with the start page, so asking again never helps and a reload does.
    const gone = Platform.OS === "web" && !error?.includes(NOT_REACHED);
    return (
      <Place {...props} failed={!!error}>
        {error ? (
          <ErrorState
            title="Couldn't load this page"
            message={gone ? "Comma may have been updated since you opened it." : "Check your connection, then try again."}
            action={gone ? "Reload" : undefined}
            onRetry={gone ? () => window.location.reload() : start}
          />
        ) : <CenteredSpinner />}
      </Place>
    );
  }
  return Object.assign(Page, { get, listen, preload });
}
