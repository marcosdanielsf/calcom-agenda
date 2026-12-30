import { localStorage } from "@calcom/lib/webstorage";
import { createParser, useQueryState } from "nuqs";
import { useEffect, useRef, useSyncExternalStore } from "react";

// Chave nova quando o padrão virou calendário: a antiga guardava "list" só por ter sido o padrão.
const STORAGE_KEY = "bookings-preferred-view-v2";

type BookingView = "list" | "calendar";

// A Agenda abre no calendário, como o Google Agenda; a lista fica a um toque.
export const DEFAULT_BOOKINGS_VIEW: BookingView = "calendar";

const viewParser = createParser({
  parse: (value: string): BookingView => {
    if (value === "list") return "list";
    return "calendar";
  },
  serialize: (value: BookingView) => value,
});

// Create a store for localStorage value
const createLocalStorageStore = () => {
  let listeners: Array<() => void> = [];

  const subscribe = (listener: () => void) => {
    listeners.push(listener);
    return () => {
      listeners = listeners.filter((l) => l !== listener);
    };
  };

  const getSnapshot = (): BookingView => {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === "list" || stored === "calendar") {
      return stored;
    }
    return DEFAULT_BOOKINGS_VIEW;
  };

  const getServerSnapshot = (): BookingView => {
    return DEFAULT_BOOKINGS_VIEW;
  };

  const notify = () => {
    listeners.forEach((listener) => listener());
  };

  return { subscribe, getSnapshot, getServerSnapshot, notify };
};

const localStorageStore = createLocalStorageStore();

type UseBookingsViewOptions = {
  bookingsV3Enabled: boolean;
  syncPreference?: boolean;
};

export function useBookingsView({ bookingsV3Enabled, syncPreference = false }: UseBookingsViewOptions) {
  // Always use the same default for useQueryState to keep instances in sync
  const [_view, setView] = useQueryState("view", viewParser.withDefault(DEFAULT_BOOKINGS_VIEW));

  // Track if we've completed the initial sync to prevent race conditions
  const isInitializedRef = useRef(false);

  // Read from localStorage using useSyncExternalStore
  const storedView = useSyncExternalStore(
    localStorageStore.subscribe,
    localStorageStore.getSnapshot,
    localStorageStore.getServerSnapshot
  );

  // Force view to be "list" if calendar view is disabled
  const view = bookingsV3Enabled ? _view : "list";

  // Sync localStorage value to URL on initial mount
  useEffect(() => {
    // The toolbar remounts on every view change. Only the stable parent restores the last view.
    if (!syncPreference) return;
    // Only sync if there's no URL parameter AND localStorage has a non-default value
    const urlHasViewParam =
      typeof window !== "undefined" && new URLSearchParams(window.location.search).has("view");

    if (!urlHasViewParam && storedView !== DEFAULT_BOOKINGS_VIEW && _view !== storedView) {
      setView(storedView);
    } else {
      // No sync needed, mark as initialized
      isInitializedRef.current = true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Mark as initialized when _view matches storedView after initial sync
  useEffect(() => {
    if (!isInitializedRef.current && _view === storedView) {
      isInitializedRef.current = true;
    }
  }, [_view, storedView]);

  // Sync to localStorage when view changes (only if initialized)
  useEffect(() => {
    if (!syncPreference || !isInitializedRef.current) return;

    if (bookingsV3Enabled && view && view !== storedView) {
      localStorage.setItem(STORAGE_KEY, view);
      localStorageStore.notify(); // Notify all subscribers
    }
  }, [view, storedView, bookingsV3Enabled, syncPreference]);

  return [view, setView] as const;
}
