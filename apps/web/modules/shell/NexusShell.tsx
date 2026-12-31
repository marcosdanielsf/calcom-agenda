"use client";

import { useIsStandalone } from "@calcom/lib/hooks/useIsStandalone";
// Atualizado: 2026-10-06 10:12 BRT. Preferencias visuais, nunca autoridade de acesso.
import { resolveDestRoute, routeToDest } from "@calcom/web/lib/nexus-sso/destRoutes";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { ReactNode } from "react";
import { createContext, useContext, useEffect, useRef, useState } from "react";

export const NEXUS_SHELL_COOKIE = "nexus_agenda_shell";
export const NEXUS_THEME_COOKIE = "nexus_agenda_theme";
const NEXUS_THEME_PARENT_ORIGIN = "https://nexus.socialfy.me";
const routes = ["/event-types", "/bookings", "/availability", "/apps", "/settings"];
const NexusShellContext = createContext(false);
const NexusParentContext = createContext<string | null>(null);
const NexusWeekStartContext = createContext<0 | 1 | 6 | null>(null);
export const useNexusWeekStart = () => useContext(NexusWeekStartContext);
type NexusTheme = "light" | "dark";
type ParentTheme = { theme: NexusTheme; requestSignature: string };
const NexusThemeContext = createContext<NexusTheme | null>(null);
export type BookingContact = { name: string; email: string };
const NexusContactBookingContext = createContext<string | null>(null);
const NexusAppointmentContext = createContext<string | null>(null);
type SchedulePreview = { savedAt: number; content: ReactNode };
const SchedulePreviewContext = createContext<{ current: SchedulePreview | null } | null>(null);
export const useSchedulePreview = () => useContext(SchedulePreviewContext);

function applyDocumentTheme(theme: NexusTheme) {
  const root = document.documentElement;
  if (root.dataset.nexusThemeOwned !== "true") {
    root.dataset.nexusPreviousDark = root.classList.contains("dark") ? "true" : "false";
    root.dataset.nexusPreviousColorScheme = root.style.colorScheme;
  }
  root.dataset.nexusThemeOwned = "true";
  root.classList.toggle("dark", theme === "dark");
  root.style.colorScheme = theme;
}

function restoreDocumentTheme() {
  const root = document.documentElement;
  if (root.dataset.nexusThemeOwned !== "true") return;
  root.classList.toggle("dark", root.dataset.nexusPreviousDark === "true");
  root.style.colorScheme = root.dataset.nexusPreviousColorScheme ?? "";
  delete root.dataset.nexusThemeOwned;
  delete root.dataset.nexusPreviousDark;
  delete root.dataset.nexusPreviousColorScheme;
}

function writeThemeCookie(theme: NexusTheme) {
  try {
    document.cookie = `${NEXUS_THEME_COOKIE}=${theme}; Path=/; SameSite=Lax; Max-Age=86400${window.location.protocol === "https:" ? "; Secure" : ""}`;
  } catch {
    // O tema da aba continua valido quando o navegador bloqueia persistencia.
  }
}

function isThemeMessage(data: unknown): data is { type: "nexus:theme"; theme: NexusTheme } {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
  const prototype = Object.getPrototypeOf(data);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Object.keys(data).sort();
  if (keys.length !== 2 || keys[0] !== "theme" || keys[1] !== "type") return false;
  const message = data as Record<string, unknown>;
  return message.type === "nexus:theme" && (message.theme === "light" || message.theme === "dark");
}

function isNavigateMessage(data: unknown): data is { type: "nexus:navigate"; dest: string } {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
  const prototype = Object.getPrototypeOf(data);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Object.keys(data).sort();
  if (keys.length !== 2 || keys[0] !== "dest" || keys[1] !== "type") return false;
  const message = data as Record<string, unknown>;
  return message.type === "nexus:navigate" && typeof message.dest === "string";
}

function isContactBookingReady(data: unknown): boolean {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
  const prototype = Object.getPrototypeOf(data);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const keys = Object.keys(data);
  return (
    keys.length === 1 &&
    keys[0] === "type" &&
    (data as { type: unknown }).type === "nexus:contact-booking-ready"
  );
}

export function isNexusShellRoute(pathname: string | null) {
  return routes.some((route) => pathname === route || pathname?.startsWith(`${route}/`));
}

export function NexusShellProvider({
  initialPreference,
  initialTheme,
  localThemeMessageOrigin,
  children,
}: {
  initialPreference?: string;
  initialTheme?: string;
  localThemeMessageOrigin?: string;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const search = useSearchParams();
  const isStandalone = useIsStandalone();
  const requested = search?.get("shell");
  const requestedTheme = search?.get("theme");
  const requestSignature = search?.toString() ?? "";
  const [preference, setPreference] = useState(initialPreference === "nexus");
  const [themePreference, setThemePreference] = useState<NexusTheme>(
    initialTheme === "dark" ? "dark" : "light"
  );
  const [parentTheme, setParentTheme] = useState<ParentTheme | null>(null);
  const [weekStart, setWeekStart] = useState<0 | 1 | 6 | null>(null);
  const [contactBookingOrigin, setContactBookingOrigin] = useState<string | null>(null);
  const [appointmentOrigin, setAppointmentOrigin] = useState<string | null>(null);
  // Only noninteractive text, kept inside this SSO document. Never send schedules to the parent.
  const schedules = useRef<SchedulePreview | null>(null);
  const [preview, setPreview] = useState<SchedulePreview | null>(null);
  const allowed = isNexusShellRoute(pathname);
  // A URL explicita ganha do cookie, inclusive para sair do modo integrado.
  const active = allowed && !isStandalone && (requested == null ? preference : requested === "nexus");
  const queryTheme: NexusTheme =
    requestedTheme == null ? themePreference : requestedTheme === "dark" ? "dark" : "light";
  const theme = parentTheme?.requestSignature === requestSignature ? parentTheme.theme : queryTheme;

  useEffect(() => {
    if (requested !== "nexus" && requested !== "standalone") return;
    if (!allowed && requested === "nexus") return;
    const enabled = requested === "nexus";
    setPreference(enabled);
    try {
      document.cookie = `${NEXUS_SHELL_COOKIE}=${enabled ? "nexus" : ""}; Path=/; SameSite=Lax; Max-Age=${enabled ? 86400 : 0}${window.location.protocol === "https:" ? "; Secure" : ""}`;
    } catch {
      // Bloqueio de cookies nao deve impedir o modo explicito nesta aba.
    }
  }, [allowed, requested]);

  useEffect(() => {
    if (!active || requestedTheme == null) return;
    setThemePreference(theme);
    writeThemeCookie(theme);
  }, [active, requestedTheme, theme]);

  useEffect(() => {
    if (active) {
      applyDocumentTheme(theme);
      return;
    }
    restoreDocumentTheme();
  }, [active, theme]);

  useEffect(() => {
    if (!active) {
      setContactBookingOrigin(null);
      setAppointmentOrigin(null);
      setWeekStart(null);
      return;
    }
    const handleParentMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      if (event.origin !== NEXUS_THEME_PARENT_ORIGIN && event.origin !== localThemeMessageOrigin) return;
      if (window.parent !== window && event.data?.type === "nexus:week-start") {
        const value = event.data.value;
        if (value === null || value === 0 || value === 1 || value === 6) setWeekStart(value);
        return;
      }
      if (
        window.parent !== window &&
        event.data?.type === "nexus:appointment-ready" &&
        Object.keys(event.data).length === 1
      ) {
        setAppointmentOrigin(event.origin);
        return;
      }
      if (window.parent !== window && isContactBookingReady(event.data)) {
        setContactBookingOrigin(event.origin);
        return;
      }
      if (!isThemeMessage(event.data)) return;
      const url = new URL(window.location.href);
      url.searchParams.set("theme", event.data.theme);
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      setParentTheme({ theme: event.data.theme, requestSignature });
      setThemePreference(event.data.theme);
      writeThemeCookie(event.data.theme);
    };
    window.addEventListener("message", handleParentMessage);
    if (window.parent !== window) {
      window.parent.postMessage(
        { type: "nexus:theme-ready" },
        localThemeMessageOrigin ?? NEXUS_THEME_PARENT_ORIGIN
      );
    }
    return () => window.removeEventListener("message", handleParentMessage);
  }, [active, localThemeMessageOrigin, requestSignature]);

  // Navegacao sem recarregar: o Nexus pede a aba, o motor troca a rota dentro do mesmo documento.
  useEffect(() => {
    if (!active) return;
    const handleNavigateMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      if (event.origin !== NEXUS_THEME_PARENT_ORIGIN && event.origin !== localThemeMessageOrigin) return;
      if (!isNavigateMessage(event.data)) return;
      const route = resolveDestRoute(event.data.dest);
      if (!route) return;
      const cached = schedules.current;
      setPreview(
        event.data.dest === "availability" &&
          pathname !== route &&
          cached &&
          Date.now() - cached.savedAt < 60_000
          ? cached
          : null
      );
      routerRef.current.push(`${route}?shell=nexus&theme=${theme}`);
    };
    window.addEventListener("message", handleNavigateMessage);
    return () => window.removeEventListener("message", handleNavigateMessage);
  }, [active, localThemeMessageOrigin, pathname, theme]);

  useEffect(() => {
    if (!active) schedules.current = null;
    setPreview(null);
  }, [active, pathname]);

  useEffect(() => {
    if (!active || !preview || window.parent === window) return;
    window.parent.postMessage(
      { type: "nexus:schedule-preview" },
      localThemeMessageOrigin ?? NEXUS_THEME_PARENT_ORIGIN
    );
  }, [active, preview, localThemeMessageOrigin]);

  // O pai acompanha a aba pela rota do quadro; roda tambem na carga, logo depois do theme-ready.
  useEffect(() => {
    if (!active || window.parent === window) return;
    const dest = routeToDest(pathname);
    if (!dest) return;
    window.parent.postMessage(
      { type: "nexus:route", dest },
      localThemeMessageOrigin ?? NEXUS_THEME_PARENT_ORIGIN
    );
  }, [active, pathname, localThemeMessageOrigin]);

  const canRequestContactBooking =
    active &&
    contactBookingOrigin &&
    (contactBookingOrigin === NEXUS_THEME_PARENT_ORIGIN || contactBookingOrigin === localThemeMessageOrigin);
  return (
    <NexusShellContext.Provider value={active}>
      <NexusParentContext.Provider value={active ? localThemeMessageOrigin ?? NEXUS_THEME_PARENT_ORIGIN : null}>
      <NexusThemeContext.Provider value={active ? theme : null}>
        {active && <span hidden data-nexus-shell="true" data-nexus-theme={theme} />}
        <NexusContactBookingContext.Provider value={canRequestContactBooking ? contactBookingOrigin : null}>
          <NexusAppointmentContext.Provider
            value={
              canRequestContactBooking && appointmentOrigin === contactBookingOrigin
                ? appointmentOrigin
                : null
            }>
            <SchedulePreviewContext.Provider value={active ? schedules : null}>
              {active && preview && <div data-nexus-schedules-preview="true">{preview.content}</div>}
              <NexusWeekStartContext.Provider value={active ? weekStart : null}>
                <div style={{ display: active && preview ? "none" : "contents" }}>{children}</div>
              </NexusWeekStartContext.Provider>
            </SchedulePreviewContext.Provider>
          </NexusAppointmentContext.Provider>
        </NexusContactBookingContext.Provider>
      </NexusThemeContext.Provider>
      </NexusParentContext.Provider>
    </NexusShellContext.Provider>
  );
}

export const useNexusShell = () => useContext(NexusShellContext);
export function useNexusTeamCalendar() {
  const origin = useContext(NexusParentContext);
  return origin ? (kind: "round_robin" | "collective") => {
    if (window.parent !== window) window.parent.postMessage({ type: "nexus:team-calendar", kind }, origin);
  } : null;
}
export function useNexusAppointment() {
  const origin = useContext(NexusAppointmentContext);
  return origin ? () => window.parent.postMessage({ type: "nexus:appointment-open" }, origin) : null;
}
export const useNexusTheme = () => useContext(NexusThemeContext);
export function useNexusBookingsView(view: "calendar" | "list") {
  const origin = useContext(NexusContactBookingContext);
  useEffect(() => {
    if (origin) window.parent.postMessage({ type: "nexus:bookings-view", view }, origin);
  }, [origin, view]);
}

export function useNexusContactBooking(onPick?: (contact: BookingContact) => void) {
  const origin = useContext(NexusContactBookingContext);
  const pending = useRef<MessagePort | null>(null);
  useEffect(
    () => () => {
      pending.current?.close();
      pending.current = null;
    },
    [origin]
  );
  if (!origin) return null;
  return () => {
    const request = { type: "nexus:contact-booking" };
    if (!onPick || typeof MessageChannel === "undefined") {
      window.parent.postMessage(request, origin);
      return;
    }
    pending.current?.close();
    const { port1, port2 } = new MessageChannel();
    pending.current = port1;
    port1.onmessage = ({ data }) => {
      if (pending.current !== port1) return;
      port1.close();
      pending.current = null;
      if (typeof data?.name === "string" && typeof data.email === "string" && data.email.trim()) {
        onPick({ name: data.name.trim(), email: data.email.trim() });
      }
    };
    window.parent.postMessage(request, origin, [port2]);
  };
}
