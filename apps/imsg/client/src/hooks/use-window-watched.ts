import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";

function windowWatched(): boolean {
  if (Platform.OS !== "web") return AppState.currentState === "active";
  return document.visibilityState === "visible" && document.hasFocus();
}

function subscribeWatched(onChange: () => void): () => void {
  if (Platform.OS !== "web") {
    const subscription = AppState.addEventListener("change", onChange);
    return () => subscription.remove();
  }
  window.addEventListener("focus", onChange);
  window.addEventListener("blur", onChange);
  document.addEventListener("visibilitychange", onChange);
  return () => {
    window.removeEventListener("focus", onChange);
    window.removeEventListener("blur", onChange);
    document.removeEventListener("visibilitychange", onChange);
  };
}

/** Whether the user is looking: the window is visible and in front of other apps, or on the phone the app is open. */
export const useWindowWatched = (): boolean => useSyncExternalStore(subscribeWatched, windowWatched);
