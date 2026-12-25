import { useSyncExternalStore, type ComponentType, type JSX } from "react";
import { StyleSheet, View } from "react-native";

/**
 * Surfaces off the first-paint path load as their own web chunks. Until the chunk arrives the
 * surface renders an empty view that fills the pane, card or screen it would fill, so nothing
 * around it moves. A plain state update shows it, not Suspense: a lazy boundary inside an overlay
 * portal stayed on its fallback after another lazy surface had loaded.
 */
export function afterFirstPaint(run: () => void): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(run, 0)));
  } else {
    setTimeout(run, 0);
  }
}

const fill = () => <View style={styles.fill} />;

export function deferred<P extends object>(
  load: () => Promise<ComponentType<P>>,
  Fallback: (props: P) => JSX.Element = fill,
  onLoadError?: () => void,
  waitForPaint = false,
) {
  let loaded: ComponentType<P> | null = null;
  let pending: Promise<ComponentType<P>> | null = null;
  const listeners = new Set<() => void>();
  const preload = (): Promise<ComponentType<P>> =>
    (pending ??= load().then(
      (Component) => {
        loaded = Component;
        for (const listener of listeners) listener();
        return Component;
      },
      (error: unknown) => {
        pending = null;
        throw error;
      },
    ));
  const start = (): void => {
    void preload().catch(() => {
      onLoadError?.();
    });
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    if (!loaded) {
      if (waitForPaint) afterFirstPaint(start);
      else start();
    }
    return () => {
      listeners.delete(listener);
    };
  };
  const getSnapshot = (): ComponentType<P> | null => loaded;
  function Deferred(props: P): JSX.Element {
    const Component = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
    return Component ? <Component {...props} /> : <Fallback {...props} />;
  }
  return Object.assign(Deferred, { preload });
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
