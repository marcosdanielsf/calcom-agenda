// Criado: 2026-12-15 BRT. O Google recusa por limite de taxa ANTES de gravar, então repetir não duplica o evento. Sem isto a
// reserva ficava aceita, sem evento no Google e sem link da reunião. Só repete limite de taxa: queda, 5xx e cota esgotada
// seguem como erro, porque ali o efeito é incerto ou esperar não resolve.
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"]);
/** Soma abaixo de 3 s: quem chama pela IA de voz espera 8 s pela reserva inteira. */
const DELAYS_MS = [500, 1500];

export function isGoogleRateLimit(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as {
    code?: unknown;
    status?: unknown;
    errors?: unknown;
    response?: { status?: unknown; data?: { error?: { errors?: unknown } } };
  };
  const status = Number(e.response?.status ?? e.status ?? e.code);
  if (status === 429) return true;
  if (status !== 403) return false;
  const details = e.response?.data?.error?.errors ?? e.errors;
  return (
    Array.isArray(details) &&
    details.some((item) => RATE_LIMIT_REASONS.has(String((item as { reason?: unknown } | null)?.reason)))
  );
}

export async function retryOnGoogleRateLimit<T>(
  call: () => Promise<T>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
): Promise<T> {
  for (const delay of DELAYS_MS) {
    try {
      return await call();
    } catch (error) {
      if (!isGoogleRateLimit(error)) throw error;
      await wait(delay + Math.floor(Math.random() * 250));
    }
  }
  return call();
}
