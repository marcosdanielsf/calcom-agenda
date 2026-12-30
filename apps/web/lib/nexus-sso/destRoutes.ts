// Modulo puro (sem node:*), importado pelo servidor (login unico) e pelo navegador (NexusShell).
// Mapa unico de destino do Nexus para rota do motor.
export const DEST_ROUTES = {
  "event-types": "/event-types",
  bookings: "/bookings/upcoming",
  availability: "/availability",
  apps: "/apps",
  settings: "/settings/my-account/general",
} as const;

export type NexusSsoDest = keyof typeof DEST_ROUTES;

export function resolveDestRoute(dest: unknown): string | null {
  if (typeof dest !== "string" || !Object.hasOwn(DEST_ROUTES, dest)) return null;
  return DEST_ROUTES[dest as NexusSsoDest];
}

// Conexões controla o próprio destino. A navegação interna de apps não troca a aba do Nexus.
const SEGMENT_TO_DEST: Record<string, NexusSsoDest> = {
  "event-types": "event-types",
  bookings: "bookings",
  availability: "availability",
  settings: "settings",
};

// Aba do Nexus a que um pathname do motor pertence (/bookings/past vira bookings), ou null.
export function routeToDest(pathname: string | null | undefined): NexusSsoDest | null {
  if (!pathname) return null;
  const segment = pathname.split("/")[1] ?? "";
  return Object.hasOwn(SEGMENT_TO_DEST, segment) ? SEGMENT_TO_DEST[segment] : null;
}
