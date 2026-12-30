// Criado: 2026-10-13 22:3x BRT. O dono do tipo de agendamento (tipo pessoal) cria uma reserva de dentro
// da agenda, como no Google Agenda: sem trava de disponibilidade, de limite de reservas nem de antecedência.
// Só o tipo ligado a um serviço clínico do Nexus entra na trava por profissional e recusa sobreposição.
// O cliente recebe os mesmos e-mails e o evento vai para o calendário conectado como qualquer reserva.
import type { CreateRegularBookingData } from "@calcom/features/bookings/lib/dto/types";
import {
  clinicalMappedIndividualOwner,
  hasProfessionalBookingConflict,
  withProfessionalBookingLock,
} from "@calcom/features/bookings/lib/professionalBookingLock";
import { checkRateLimitAndThrowError } from "@calcom/lib/checkRateLimitAndThrowError";
import { ErrorCode } from "@calcom/lib/errorCodes";
import { HttpError } from "@calcom/lib/http-error";
import { parseRecurringEvent } from "@calcom/lib/isRecurringEvent";
import { usesNexusBooking } from "@calcom/lib/nexus-booking/server";
import { buildGridBookingSeries } from "@calcom/lib/parse-dates";
import { prisma } from "@calcom/prisma";
import { CreationSource, SchedulingType } from "@calcom/prisma/enums";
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
};

export const NEXUS_OWNER_BOOKING_ORIGIN = "agenda_grid";

type OwnerBookingResult = {
  uid: string | null;
  id: number | null;
  count?: number;
  seriesId?: string;
  seriesState?: "complete" | "partial" | "unverified";
};

export async function createByOwnerHandler({
  ctx,
  input,
}: CreateByOwnerOptions): Promise<OwnerBookingResult> {
  // Com o motor em modo Nexus a reserva pública vai para o Nexus; esta rota só sabe gravar no motor nativo.
  if (usesNexusBooking()) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "agenda_new_booking_unavailable_in_nexus_mode",
    });
  }
  await checkRateLimitAndThrowError({ rateLimitingType: "core", identifier: `createByOwner:${ctx.user.id}` });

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
  const [teamCalendar] = eventType.teamId ? await gridRoundRobinsFor(ctx.user.id, eventType.id) : [];
  if (
    eventType.teamId &&
    (eventType.schedulingType !== SchedulingType.ROUND_ROBIN ||
      !teamCalendar ||
      teamCalendar.teamId !== eventType.teamId)
  ) {
    throw new TRPCError({ code: "NOT_FOUND", message: "event_type_not_found" });
  }
  const host = teamCalendar?.hosts.find(({ id }) => id === input.hostId);
  if ((eventType.teamId && !host) || (!eventType.teamId && input.hostId !== undefined)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "agenda_new_booking_host_unavailable" });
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
    const { count, requestId, reconcileOnly } = input.recurrence;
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
    const existing = await readSeries();
    if (existing.count || reconcileOnly) return existing;
    const recurrence = parseRecurringEvent(eventType.recurringEvent);
    const seriesTimeZone = host?.timeZone ?? eventType.owner?.timeZone;
    if (
      (!expectedOrganizer && eventType.schedulingType) ||
      clinicalOwnerId ||
      eventType.seatsPerTimeSlot ||
      !recurrence ||
      !seriesTimeZone ||
      count > recurrence.count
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
    try {
      await getRecurringBookingService().createBooking({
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
        },
        creationSource: CreationSource.WEBAPP,
      });
    } catch (cause) {
      const recovered = await readSeries();
      if (recovered.count) return recovered;
      if (cause instanceof HttpError) {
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
    return readSeries();
  }

  // Import tardio: carregar o serviço de reserva no topo puxaria a cadeia inteira de apps ao montar o router.
  const { getRegularBookingService } = await import(
    "@calcom/features/bookings/di/RegularBookingService.container"
  );
  const create = async () => {
    const booking = await getRegularBookingService()
      .createBooking({
        bookingData,
        bookingMeta: {
          userId: ctx.user.id,
          hostname,
          skipAvailabilityCheck: !host,
          skipEventLimitsCheck: !host,
          isOwnerBooking: !host,
          expectedOrganizer,
        },
      })
      .catch((cause: unknown) => {
        if (cause instanceof HttpError && cause.message === "agenda_new_booking_host_unavailable") {
          throw new TRPCError({ code: "CONFLICT", message: cause.message, cause });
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
