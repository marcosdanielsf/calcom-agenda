import process from "node:process";

/** Trava temporária da repetição escolhida na criação (equipe e agenda-ia). Só servidor. */
export const isGridSeriesRepeatEnabled = () => process.env.NEXUS_BOOKING_RECURRENCE_ENABLED === "1";

type SeriesEventTypeRules = {
  metadata?: unknown;
  price?: number | null;
  seatsPerTimeSlot?: number | null;
  bookingLimits?: unknown;
  durationLimits?: unknown;
  teamBookingLimits?: unknown;
  maxActiveBookingsPerBooker?: number | null;
  requiresConfirmation?: boolean | null;
  requiresConfirmationForFreeEmail?: boolean | null;
};

const hasLimit = (value: unknown) => !!value && typeof value === "object" && Object.keys(value).length > 0;

/**
 * Tipos que não aceitam a repetição escolhida na criação: vagas, pagamento, serviço clínico, confirmação (a série
 * nasceria pendente e sem aviso) e qualquer limite (a conferência prévia não conta as datas da própria série).
 */
export function allowsGridSeries(type: SeriesEventTypeRules) {
  const metadata = (type.metadata ?? {}) as {
    nexusServiceId?: unknown;
    requiresBookingPayment?: unknown;
    requiresConfirmationThreshold?: unknown;
    apps?: Record<string, { enabled?: boolean; price?: number } | null>;
  };
  return !(
    type.seatsPerTimeSlot ||
    Number(type.price) > 0 ||
    Object.values(metadata.apps ?? {}).some((app) => !!app?.enabled && Number(app.price) > 0) ||
    metadata.nexusServiceId ||
    metadata.requiresBookingPayment ||
    type.requiresConfirmation ||
    type.requiresConfirmationForFreeEmail ||
    metadata.requiresConfirmationThreshold ||
    hasLimit(type.bookingLimits) ||
    hasLimit(type.durationLimits) ||
    hasLimit(type.teamBookingLimits) ||
    type.maxActiveBookingsPerBooker
  );
}
