/**
 * Domain types for Booking Services
 * These types are framework-agnostic and contain only the data required for booking operations
 */
import type getBookingDataSchema from "@calcom/features/bookings/lib/getBookingDataSchema";
import type getBookingDataSchemaForApi from "@calcom/features/bookings/lib/getBookingDataSchemaForApi";
import type { TraceContext } from "@calcom/lib/tracing";
import type { SchedulingType } from "@calcom/prisma/enums";

import type { ExtendedBookingCreateBody } from "../bookingCreateBodySchema";
import type { RegularBookingService } from "../service/RegularBookingService";

export type BookingDataSchemaGetter = typeof getBookingDataSchema | typeof getBookingDataSchemaForApi;

export type CreateRegularBookingData = ExtendedBookingCreateBody;

export type CreateRecurringBookingData = (ExtendedBookingCreateBody & {
  schedulingType?: SchedulingType;
})[];

export type PlatformParams = {
  platformClientId?: string;
  platformCancelUrl?: string;
  platformBookingUrl?: string;
  platformRescheduleUrl?: string;
  platformBookingLocation?: string;
  areCalendarEventsEnabled?: boolean;
  skipAvailabilityCheck?: boolean;
  skipEventLimitsCheck?: boolean;
  skipCalendarSyncTaskCreation?: boolean;
  /**
   * Reserva criada pelo dono do tipo de dentro da agenda (clique na grade). Pula antecedência, janela de
   * datas e data no passado, dispensa verificação de e-mail e nasce confirmada quando não há pagamento.
   */
  isOwnerBooking?: boolean;
  /**
   * Reserva do Nexus com horario personalizado: aceita duracao diferente da do tipo (1 minuto a 24 h). Vem sempre
   * junto de `skipAvailabilityCheck`, que dispensa TODA a conferencia padrao (expediente, feriado, limites, restricao).
   * Tipo com limites ou agenda de restricao e recusado antes pelo Nexus. A ocupacao (reservas, agenda externa, intervalos,
   * Pix e ausencia) quem confere e o servidor do Nexus, sob o trava do profissional, antes de criar a reserva.
   */
  allowCustomLength?: boolean;
  /** Titulo da reserva escolhido pelo Nexus; substitui o modelo do tipo so nesta reserva. */
  customTitle?: string;
  /** Sinal interno do servidor para criar reserva gratuita pendente de confirmacao. */
  forceUnconfirmed?: boolean;
};

export type CreateBookingMeta = {
  userId?: number;
  internalServiceCollective?: import("../nexusServiceCollective").InternalServiceCollective;
  publicCollectiveBookingLink?: import("../nexusServiceCollective").PublicCollectiveBookingLink;
  /** Identidade já autorizada no servidor para a criação pela grade. */
  expectedOrganizer?: { id: number; teamId: number };
  userUuid?: string;
  // These used to come from headers but now we're passing them as params
  hostname?: string;
  /** Reserva pela página pública: as perguntas obrigatórias do formulário do Nexus valem. Só as rotas públicas marcam. */
  requireNexusForm?: boolean;
  forcedSlug?: string;
  noEmail?: boolean;
  traceContext?: TraceContext;
  /** Repetição escolhida na grade; vale no lugar da configuração do tipo. Só o servidor preenche. */
  seriesRecurrence?: import("@calcom/types/Calendar").RecurringEvent & {
    byweekday?: import("rrule").Weekday[];
  };
  /** Um único aviso ao contato, enviado depois de gravada a última ocorrência da série interna. */
  seriesNotify?: boolean;
  /** Série pedida pela agenda-ia: interna como a da grade, mas sem privilégio de dono. */
  agentSeries?: boolean;
} & PlatformParams;

export type BookingHandlerInput = {
  bookingData: CreateRegularBookingData;
} & CreateBookingMeta;

// TODO: In a followup PR, we working on defining the type here itself instead of inferring it.
export type RegularBookingCreateResult = Awaited<ReturnType<RegularBookingService["createBooking"]>>;

// More properties to be added to this config in followup PRs
export type BookingFlowConfig = {
  isDryRun: boolean;
};
