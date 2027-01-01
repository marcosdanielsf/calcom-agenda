// Criado: 2026-10-13 22:3x BRT. O dono do tipo de agendamento (tipo pessoal) cria uma reserva de dentro
// da agenda, como no Google Agenda: sem trava de disponibilidade, de limite de reservas nem de antecedência.
// Só o tipo ligado a um serviço clínico do Nexus entra na trava por profissional e recusa sobreposição.
// O cliente recebe os mesmos e-mails e o evento vai para o calendário conectado como qualquer reserva.
import type { CreateRegularBookingData } from "@calcom/features/bookings/lib/dto/types";
import {
  gridServiceCollectivesFor,
  validateNexusServiceCollective,
} from "@calcom/features/bookings/lib/nexusServiceCollective";
import {
  clinicalMappedIndividualOwner,
  hasProfessionalBookingConflict,
  withProfessionalBookingLock,
} from "@calcom/features/bookings/lib/professionalBookingLock";
import { isNexusServiceCollective } from "@calcom/features/eventtypes/lib/isNexusServiceCollective";
import { checkRateLimitAndThrowError } from "@calcom/lib/checkRateLimitAndThrowError";
import { ErrorCode } from "@calcom/lib/errorCodes";
import { isGridSeriesRepeatEnabled } from "@calcom/lib/gridSeriesFlag";
import { HttpError } from "@calcom/lib/http-error";
import { parseRecurringEvent } from "@calcom/lib/isRecurringEvent";
import { usesNexusBooking } from "@calcom/lib/nexus-booking/server";
import { buildGridBookingSeries, gridSeriesRule } from "@calcom/lib/parse-dates";
import { prisma } from "@calcom/prisma";
import { CreationSource, SchedulingType } from "@calcom/prisma/enums";
import { withBookingSeriesLock } from "@calcom/prisma/withBookingSeriesLock";
import { TRPCError } from "@trpc/server";
import { v5 as uuidv5 } from "uuid";
import type { TrpcSessionUser } from "../../../types";
import { gridRoundRobinsFor } from "../eventTypes/listWithTeam.handler";
import type { TCreateByOwnerInputSchema } from "./createByOwner.schema";

type CreateByOwnerOptions = {
  ctx: {
    user: Pick<NonNullable<TrpcSessionUser>, "id" | "locale">;
    req?: { headers?: { host?: string } };
  };
  input: TCreateByOwnerInputSchema;
  /** Título escolhido pelo chamador do servidor; vale só para a série. Não vem da tela (tRPC). */
  customTitle?: string;
};

export const NEXUS_OWNER_BOOKING_ORIGIN = "agenda_grid";

type OwnerBookingResult = {
  uid: string | null;
  id: number | null;
  count?: number;
  seriesId?: string;
  seriesState?: "complete" | "partial" | "unverified" | "conflict";
  /** Inícios indisponíveis: nada foi gravado. */
  conflicts?: string[];
  /** Falso = série criada, mas o aviso pedido ao contato não saiu. */
  notified?: boolean;
};

export async function createByOwnerHandler({
  ctx,
  input,
  customTitle,
}: CreateByOwnerOptions): Promise<OwnerBookingResult> {
  // Com o motor em modo Nexus a reserva pública vai para o Nexus; esta rota só sabe gravar no motor nativo.
  if (usesNexusBooking()) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "agenda_new_booking_unavailable_in_nexus_mode",
    });
  }
  await checkRateLimitAndThrowError({ rateLimitingType: "core", identifier: `createByOwner:${ctx.user.id}` });
  // Desligada, só existe a série pela configuração do tipo, sem aviso ao contato.
  const repeatEnabled = isGridSeriesRepeatEnabled();
  if (input.recurrence?.frequency && !repeatEnabled) {
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "agenda_new_booking_recurrence_unavailable" });
  }

  const eventType = await prisma.eventType.findUnique({
    where: { id: input.eventTypeId },
    select: {
      id: true,
      userId: true,
      teamId: true,
      schedulingType: true,
      seatsPerTimeSlot: true,
      metadata: true,
      recurringEvent: true,
      owner: { select: { timeZone: true } },
    },
  });
  // Tipo de outra conta responde como inexistente: não revela que o id existe.
  if (!eventType || (!eventType.teamId && eventType.userId !== ctx.user.id)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "event_type_not_found" });
  }
  const markedCollective = isNexusServiceCollective(eventType.metadata);
  const [collective] = markedCollective ? await gridServiceCollectivesFor(ctx.user.id, eventType.id) : [];
  const [teamCalendar] =
    eventType.teamId && !markedCollective ? await gridRoundRobinsFor(ctx.user.id, eventType.id) : [];
  const allowed = markedCollective
    ? collective?.teamId === eventType.teamId
    : !eventType.teamId ||
      (eventType.schedulingType === SchedulingType.ROUND_ROBIN && teamCalendar?.teamId === eventType.teamId);
  if (!allowed) {
    throw new TRPCError({ code: "NOT_FOUND", message: "event_type_not_found" });
  }
  const host = teamCalendar?.hosts.find(({ id }) => id === input.hostId);
  if (
    (eventType.teamId && !collective && !host) ||
    ((!eventType.teamId || collective) && input.hostId !== undefined)
  ) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "agenda_new_booking_host_unavailable" });
  }
  if (collective && input.recurrence) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "agenda_new_booking_recurrence_unavailable" });
  }
  const expectedOrganizer = host && eventType.teamId ? { id: host.id, teamId: eventType.teamId } : undefined;
  const clinicalOwnerId = clinicalMappedIndividualOwner(eventType);

  const { attendee, notes } = input;
  const bookingData: CreateRegularBookingData & { responses: Record<string, unknown> } = {
    eventTypeId: input.eventTypeId,
    start: input.start,
    end: input.end,
    timeZone: input.timeZone,
    language: ctx.user.locale ?? "pt-BR",
    metadata: { nexusOrigin: NEXUS_OWNER_BOOKING_ORIGIN },
    creationSource: CreationSource.WEBAPP,
    noEmail: input.notifyAttendee === false,
    ...(host ? { routedTeamMemberIds: [host.id], teamMemberEmail: host.email } : {}),
    responses: {
      name: attendee.name,
      email: attendee.email,
      guests: [],
      ...(attendee.phoneNumber ? { attendeePhoneNumber: attendee.phoneNumber } : {}),
      ...(notes ? { notes } : {}),
    },
  };

  const hostname = ctx.req?.headers?.host ?? "";
  if (input.recurrence) {
    const { count, requestId, reconcileOnly, frequency } = input.recurrence;
    const recurringEventId = uuidv5(`agenda-grid:${ctx.user.id}:${eventType.id}:${requestId}`, uuidv5.URL);
    const readSeries = async () => {
      const rows = await prisma.booking.findMany({
        where: { recurringEventId, eventTypeId: eventType.id, ...(!host ? { userId: ctx.user.id } : {}) },
        orderBy: { startTime: "asc" },
        select: { id: true, uid: true, userId: true },
      });
      // A chave da operação pertence à série. Trocar o responsável não pode
      // transformar uma repetição em nova gravação nem revelar a reserva anterior.
      if (host && rows.some((row) => row.userId !== host.id)) {
        throw new TRPCError({ code: "CONFLICT", message: "agenda_new_booking_host_unavailable" });
      }
      const seriesState: OwnerBookingResult["seriesState"] =
        rows.length === count ? "complete" : rows.length ? "partial" : "unverified";
      return {
        uid: rows[0]?.uid ?? null,
        id: rows[0]?.id ?? null,
        count: rows.length,
        seriesId: recurringEventId,
        seriesState,
      };
    };
    // The same request can arrive from two tabs with different selected hosts.
    // Hold a per-series lock until the final read, without queueing two writers.
    return withBookingSeriesLock<OwnerBookingResult>(recurringEventId, async (acquired) => {
      if (!acquired) {
        throw new TRPCError({ code: "CONFLICT", message: "agenda_new_booking_recurrence_unverified" });
      }
      // Releitura não prova que o aviso saiu: quando ele era devido, a resposta diz que não.
      const unconfirmedNotice = repeatEnabled && input.notifyAttendee !== false ? { notified: false } : {};
      const existing = await readSeries();
      if (existing.count) return { ...existing, ...unconfirmedNotice };
      if (reconcileOnly) return existing;
      const typeRecurrence = parseRecurringEvent(eventType.recurringEvent);
      const seriesTimeZone = host?.timeZone ?? eventType.owner?.timeZone;
      const maxCount = typeRecurrence?.count ?? (frequency ? 30 : 0);
      let recurrence =
        frequency && seriesTimeZone
          ? gridSeriesRule(frequency, input.start, seriesTimeZone, count)
          : typeRecurrence;
      // Tipo com intervalo próprio (quinzenal) não pode virar semanal: só aceita a mesma frequência, no mesmo passo.
      if (frequency && recurrence && typeRecurrence && typeRecurrence.interval > 1) {
        recurrence =
          frequency !== "weekdays" && recurrence.freq === typeRecurrence.freq
            ? { ...recurrence, interval: typeRecurrence.interval }
            : null;
      }
      if (
        (!expectedOrganizer && eventType.schedulingType) ||
        clinicalOwnerId ||
        eventType.seatsPerTimeSlot ||
        !recurrence ||
        !seriesTimeZone ||
        count > maxCount
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "agenda_new_booking_recurrence_unavailable",
        });
      }
      const dates = buildGridBookingSeries({
        start: input.start,
        end: input.end,
        recurrence,
        count,
        timeZone: seriesTimeZone,
      });
      if (!dates) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "agenda_new_booking_recurrence_invalid_time" });
      }
      const { getRecurringBookingService } = await import(
        "@calcom/features/bookings/di/RecurringBookingService.container"
      );
      const notify = repeatEnabled && input.notifyAttendee !== false;
      let notified = false;
      try {
        const created = await getRecurringBookingService().createBooking({
          bookingData: dates.map((date) => ({
            ...bookingData,
            ...date,
            recurringEventId,
            recurringCount: dates.length,
          })),
          bookingMeta: {
            userId: ctx.user.id,
            hostname,
            isOwnerBooking: !expectedOrganizer,
            expectedOrganizer,
            noEmail: true,
            ...(frequency ? { seriesRecurrence: recurrence } : {}),
            ...(notify ? { seriesNotify: true } : {}),
            ...(customTitle ? { customTitle } : {}),
          },
          creationSource: CreationSource.WEBAPP,
        });
        const last = created?.[created.length - 1];
        notified = !!last && "seriesNotified" in last && last.seriesNotified === true;
      } catch (cause) {
        const recovered = await readSeries();
        if (recovered.count) return { ...recovered, ...unconfirmedNotice };
        if (cause instanceof HttpError) {
          const conflicts = cause.data?.conflicts;
          if (repeatEnabled && Array.isArray(conflicts)) {
            return {
              uid: null,
              id: null,
              count: 0,
              seriesState: "conflict",
              conflicts: conflicts.map(String),
            };
          }
          if (
            cause.message === "agenda_new_booking_recurrence_conflict" ||
            cause.message === "agenda_new_booking_host_unavailable"
          ) {
            throw new TRPCError({ code: "CONFLICT", message: cause.message, cause });
          }
          if (cause.message === "agenda_new_booking_recurrence_unavailable") {
            throw new TRPCError({ code: "PRECONDITION_FAILED", message: cause.message, cause });
          }
          if (cause.message === ErrorCode.BookingTimeOutOfBounds) {
            throw new TRPCError({ code: "BAD_REQUEST", message: cause.message, cause });
          }
        }
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "agenda_new_booking_recurrence_unverified",
          cause,
        });
      }
      return { ...(await readSeries()), ...(notify ? { notified } : {}) };
    });
  }

  // Import tardio: carregar o serviço de reserva no topo puxaria a cadeia inteira de apps ao montar o router.
  const { getRegularBookingService } = await import(
    "@calcom/features/bookings/di/RegularBookingService.container"
  );
  const create = async () => {
    if (collective) {
      await validateNexusServiceCollective(ctx.user.id, collective).catch((cause: unknown) => {
        const code =
          cause instanceof HttpError && cause.statusCode === 409 ? "CONFLICT" : "INTERNAL_SERVER_ERROR";
        const message =
          code === "CONFLICT"
            ? "agenda_new_booking_collective_stale"
            : "agenda_new_booking_collective_unavailable";
        throw new TRPCError({ code, message, cause });
      });
    }
    const booking = await getRegularBookingService()
      .createBooking({
        bookingData,
        bookingMeta: {
          userId: ctx.user.id,
          hostname,
          skipAvailabilityCheck: !host && !collective,
          skipEventLimitsCheck: !host && !collective,
          isOwnerBooking: !host && !collective,
          internalServiceCollective: collective,
          expectedOrganizer,
        },
      })
      .catch((cause: unknown) => {
        if (
          collective &&
          cause instanceof Error &&
          [ErrorCode.NoAvailableUsersFound, ErrorCode.FixedHostsUnavailableForBooking].some(
            (message) => message === cause.message
          )
        ) {
          throw new TRPCError({ code: "CONFLICT", message: "agenda_new_booking_collective_busy", cause });
        }
        if (
          collective &&
          cause instanceof HttpError &&
          cause.message === "agenda_new_booking_collective_stale"
        ) {
          throw new TRPCError({ code: "CONFLICT", message: cause.message, cause });
        }
        if (
          collective &&
          cause instanceof HttpError &&
          cause.message === "agenda_new_booking_collective_unavailable"
        ) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: cause.message, cause });
        }
        if (cause instanceof HttpError && cause.message === "agenda_new_booking_host_unavailable") {
          throw new TRPCError({ code: "CONFLICT", message: cause.message, cause });
        }
        if (collective && String(cause).includes("nexus_collective_changed")) {
          throw new TRPCError({ code: "CONFLICT", message: "agenda_new_booking_collective_stale", cause });
        }
        if (String(cause).includes("nexus_time_conflict")) {
          throw new TRPCError({ code: "CONFLICT", message: "agenda_block_conflict", cause });
        }
        throw cause;
      });
    return { uid: booking.uid ?? null, id: booking.id ?? null };
  };
  if (!clinicalOwnerId) return create();
  return withProfessionalBookingLock(ctx.user.id, async () => {
    const conflict = await hasProfessionalBookingConflict({
      ownerId: ctx.user.id,
      eventTypeId: eventType.id,
      start: new Date(input.start),
      end: new Date(input.end),
    });
    if (conflict) {
      throw new TRPCError({ code: "CONFLICT", message: "professional_slot_unavailable" });
    }
    return create();
  });
}
