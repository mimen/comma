/**
 * In-process `DeviceServer` adapter for React Native / iOS (Hermes has no Web Worker).
 * Bridges `ConvexReactClient` directly to `createDeviceCopy` with the exact same disconnect/reconnect
 * semantics as the web worker (`link.ts` + `page-server.ts`).
 */
import type { ConnectionState } from "convex/browser";
import { makeFunctionReference, type FunctionReference } from "convex/server";
import { isCaughtUp } from "@/lib/live-socket";
import { signIn } from "@/lib/sign-in";
import type { DeviceServer } from "./port";

/** Small breather between fill pages so Hermes UI gestures stay smooth. */
const DEFAULT_FILL_PAUSE_MS = 16;

/** What the copy is told of a failed read. It erases itself when refused often enough, and a missing sign-in is no refusal. */
const reasonOf = (error: unknown): Error =>
  signIn.state() !== "answered" ? new Error("Not signed in yet") : error instanceof Error ? error : new Error(String(error));

export interface ConvexWatchHandle {
  localQueryResult(): unknown;
  onUpdate(callback: () => void): () => void;
}

export interface ConvexLikeClient {
  query(reference: FunctionReference<"query">, args: Record<string, unknown>): Promise<unknown>;
  mutation(reference: FunctionReference<"mutation">, args: Record<string, unknown>): Promise<unknown>;
  watchQuery(reference: FunctionReference<"query">, args: Record<string, unknown>): ConvexWatchHandle;
  connectionState(): Pick<ConnectionState, "isWebSocketConnected" | "connectionRetries">;
  subscribeToConnectionState(
    cb: (state: Pick<ConnectionState, "isWebSocketConnected" | "connectionRetries">) => void,
  ): () => void;
}

export interface NativeDeviceServer extends DeviceServer {
  dispose(): void;
}

export interface ConvexDeviceServerOpts {
  readonly fillPauseMs?: number;
}

export function convexDeviceServer(
  client: ConvexLikeClient,
  opts: ConvexDeviceServerOpts = {},
): NativeDeviceServer {
  const fillPauseMs = opts.fillPauseMs ?? DEFAULT_FILL_PAUSE_MS;
  let connected = isCaughtUp(client.connectionState());
  let disposed = false;
  let nextId = 0;

  const connListeners = new Set<() => void>();
  const pendingQueries = new Map<number, (error: Error) => void>();
  const activeWatches = new Map<number, { stop: () => void; tell: () => void }>();

  const handleConnection = (state: Pick<ConnectionState, "isWebSocketConnected" | "connectionRetries">) => {
    if (disposed) return;
    const now = isCaughtUp(state);
    if (now === connected) return;
    connected = now;
    for (const listener of connListeners) listener();
    if (!connected) {
      // Reads fail fast on disconnect so the copy can retry; mutations stay queued inside Convex.
      for (const [id, reject] of [...pendingQueries]) {
        pendingQueries.delete(id);
        reject(new Error("The connection dropped"));
      }
      return;
    }
    // After a reconnect Convex only reports changed watches; re-deliver cached results so the copy knows nothing moved.
    for (const { tell } of activeWatches.values()) tell();
  };

  const stopConn = client.subscribeToConnectionState(handleConnection);

  return {
    query(name, args) {
      if (disposed || !connected) return Promise.reject(new Error("Not connected"));
      const id = ++nextId;
      return new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const finishResolve = (value: unknown) => {
          if (settled) return;
          settled = true;
          pendingQueries.delete(id);
          resolve(value);
        };
        const finishReject = (error: Error) => {
          if (settled) return;
          settled = true;
          pendingQueries.delete(id);
          reject(error);
        };
        pendingQueries.set(id, finishReject);
        client.query(makeFunctionReference<"query">(name), args).then(
          (value: unknown) => {
            if (name === "comma/copy:fill" && fillPauseMs > 0) {
              setTimeout(() => finishResolve(value), fillPauseMs);
            } else {
              finishResolve(value);
            }
          },
          (error: unknown) => finishReject(reasonOf(error)),
        );
      });
    },

    mutate(name, args) {
      if (disposed) return Promise.reject(new Error("Device server disposed"));
      return client.mutation(makeFunctionReference<"mutation">(name), args);
    },

    watch(name, args, onValue, onError) {
      if (disposed) return () => undefined;
      const id = ++nextId;
      const handle = client.watchQuery(makeFunctionReference<"query">(name), args);
      const tell = () => {
        if (disposed || !activeWatches.has(id)) return;
        try {
          const value: unknown = handle.localQueryResult();
          if (value !== undefined) onValue(value);
        } catch (error) {
          onError(reasonOf(error));
        }
      };
      const stop = handle.onUpdate(tell);
      activeWatches.set(id, { stop, tell });
      tell();
      return () => {
        const entry = activeWatches.get(id);
        if (!entry) return;
        activeWatches.delete(id);
        entry.stop();
      };
    },

    connected: () => !disposed && connected,

    onConnection(run) {
      connListeners.add(run);
      return () => { connListeners.delete(run); };
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      stopConn();
      for (const entry of activeWatches.values()) entry.stop();
      activeWatches.clear();
      for (const reject of pendingQueries.values()) reject(new Error("Device server disposed"));
      pendingQueries.clear();
      connListeners.clear();
    },
  };
}
