// Criado: 2026-11-02 BRT. Atualizado: 2026-12-02 15:16 BRT.
// Ligacao real das operacoes da IA com o cal.com (slots, reserva, cancelamento, Prisma).
// Imports tardios: carregar o servico de reserva no topo puxaria a cadeia inteira de apps.

import { randomUUID } from "node:crypto";
import process from "node:process";
import type { LocationObject } from "@calcom/app-store/locations";
import dayjs from "@calcom/dayjs";
import {
  isRetiredPersonalBookingType,
  resolvePublicServiceCollective,
} from "@calcom/features/bookings/lib/nexusServiceCollective";
import {
  clinicalMappedIndividualOwner,
  hasProfessionalBookingConflict,
  professionalBookingLockKey,
  withProfessionalBookingLock,
} from "@calcom/features/bookings/lib/professionalBookingLock";
import { extractBaseEmail } from "@calcom/lib/extract-base-email";
import { ErrorCode } from "@calcom/lib/errorCodes";
import { HttpError } from "@calcom/lib/http-error";
import prisma from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";
import type { WebhookTriggerEvents } from "@calcom/prisma/enums";
import type { EventTypeMetadata } from "@calcom/prisma/zod-utils";
import { nexusBookingStatusKey } from "../../modules/bookings/lib/validStatuses";
import type { AgendaIaBooking, AgendaIaDeps } from "./agendaIa";
import { NexusAgendaIaError, PLACEHOLDER_DOMAIN, requireOwnerFree } from "./agendaIa";
import type { ClinicalReturnBooking, ClinicalReturnDeps } from "./clinicalReturn";
import type { CommonAppointmentBooking, CommonAppointmentDeps } from "./commonAppointment";

type DecisionScope = { tenantId: string; workspaceKey: string };

async function readPublicCollectiveBooking(
  ownerId: number,
  scope: DecisionScope,
  input: {
    requestId: string;
    pageId: string;
    serviceId: string;
  }
) {
  const result = await prisma.booking.findFirst({
    where: {
      AND: [
        { metadata: { path: ["nexusPublicCollectiveRequest"], equals: input.requestId } },
        { metadata: { path: ["nexusPublicCollectivePage"], equals: input.pageId } },
        { metadata: { path: ["nexusPublicCollectiveService"], equals: input.serviceId } },
        { metadata: { path: ["nexusPublicCollectiveOwner"], equals: String(ownerId) } },
        {
          metadata: {
            path: ["nexusPublicCollectiveScope"],
            equals: JSON.stringify([scope.tenantId, scope.workspaceKey]),
          },
        },
      ],
    },
    select: { uid: true, userId: true, startTime: true, endTime: true, status: true },
  });
  return result
    ? {
        uid: result.uid,
        organizerId: result.userId,
        startTime: result.startTime.toISOString(),
        endTime: result.endTime.toISOString(),
        status: result.status.toLowerCase(),
      }
    : null;
}

const decisionSelect = {
  recurringEventId: true,
  rescheduled: true,
  paid: true,
  payment: { select: { id: true }, take: 1 },
  eventType: {
    select: {
      userId: true,
      teamId: true,
      parentId: true,
      schedulingType: true,
      seatsPerTimeSlot: true,
      price: true,
      metadata: true,
      locations: true,
    },
  },
} satisfies Prisma.BookingSelect;

// Enable only after validating the authenticated task runner and signed delivery.
function decisionDeliveryReady() {
  return process.env.NEXUS_AGENDA_DECISIONS_ENABLED === "1" && Boolean(process.env.CRON_SECRET?.trim());
}

function decisionEligible(
  row: Prisma.BookingGetPayload<{ select: typeof decisionSelect }> & { metadata: Prisma.JsonValue },
  ownerId: number
) {
  const metadata = jsonObject(row.metadata);
  const type = row.eventType;
  const typeMetadata = jsonObject(type?.metadata);
  const paymentApps = Object.values(jsonObject(typeMetadata?.apps) ?? {}).some((value) => {
    const app = jsonObject(value);
    return !!app?.enabled && Number(app.price) > 0;
  });
  return (
    metadata?.nexusRequestedByOperator === "true" &&
    !metadata.nexusClinicalReturnCorrelation &&
    !metadata.requiresBookingPayment &&
    !row.recurringEventId &&
    !row.rescheduled &&
    !row.paid &&
    row.payment.length === 0 &&
    type?.userId === ownerId &&
    type.teamId === null &&
    type.parentId === null &&
    type.schedulingType === null &&
    type.seatsPerTimeSlot === null &&
    type.price === 0 &&
    !typeMetadata?.requiresBookingPayment &&
    !paymentApps
  );
}

function jsonObject(value?: Prisma.JsonValue): Prisma.JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

async function scopedDecisionWebhook(
  client: Pick<Prisma.TransactionClient, "webhook">,
  scope: DecisionScope,
  ownerId: number,
  eventTypeId: number,
  triggers: WebhookTriggerEvents[]
) {
  const { webhookFor, NexusTeamWebhookUnconfiguredError } = await import("./teamEventTypes");
  try {
    return await client.webhook.findFirst({
      where: {
        ...webhookFor(scope),
        active: true,
        teamId: null,
        appId: null,
        platform: false,
        platformOAuthClientId: null,
        payloadTemplate: null,
        eventTriggers: { hasEvery: triggers },
        OR: [
          { userId: ownerId, eventTypeId: null },
          { eventTypeId, eventType: { userId: ownerId, teamId: null } },
        ],
      },
      orderBy: [{ eventTypeId: { sort: "desc", nulls: "last" } }, { id: "asc" }],
      select: { id: true, subscriberUrl: true, appId: true, payloadTemplate: true, version: true },
    });
  } catch (error) {
    if (error instanceof NexusTeamWebhookUnconfiguredError) return null;
    throw error;
  }
}

export function createAgendaIaDeps(scope?: DecisionScope): AgendaIaDeps {
  const deps: AgendaIaDeps = {
    async eventTypeOwner(eventTypeId) {
      const row = await prisma.eventType.findUnique({ where: { id: eventTypeId }, select: { userId: true } });
      return row?.userId ?? null;
    },
    async personalBookingRetired(eventTypeId) {
      return isRetiredPersonalBookingType(eventTypeId).catch(() => {
        throw new NexusAgendaIaError("calendar_unavailable", 503);
      });
    },
    async eventTypeDuration(eventTypeId) {
      const row = await prisma.eventType.findUnique({ where: { id: eventTypeId }, select: { length: true } });
      return row?.length ?? null;
    },
    async eventTypePolicy(eventTypeId, ownerId) {
      const row = await prisma.eventType.findUnique({
        where: { id: eventTypeId },
        select: {
          userId: true,
          teamId: true,
          parentId: true,
          schedulingType: true,
          seatsPerTimeSlot: true,
          metadata: true,
          bookingLimits: true,
          durationLimits: true,
          restrictionScheduleId: true,
          disableGuests: true,
          owner: { select: { email: true } },
        },
      });
      if (!row) return null;
      const hasLimit = (value: unknown) =>
        !!value && typeof value === "object" && Object.keys(value).length > 0;
      return {
        disableGuests: row.disableGuests,
        ownerEmail: row.owner?.email ?? null,
        // O trava por profissional (e a ocupacao conferida sob ele) so existe para tipo individual mapeado. Limite de
        // quantidade ou de duracao e agenda de restricao so valem na conferencia padrao, que o horario personalizado
        // dispensa: tipo que usa qualquer um deles nao aceita horario personalizado.
        lockable:
          clinicalMappedIndividualOwner(row) === ownerId &&
          // Filho de tipo gerenciado responde tambem pelos limites da equipe do pai.
          row.parentId === null &&
          !hasLimit(row.bookingLimits) &&
          !hasLimit(row.durationLimits) &&
          row.restrictionScheduleId === null,
      };
    },
    async droppedGuests(emails) {
      // Mesma regra do servico de reserva (RegularBookingService): lista de bloqueio e conta que exige verificacao do e-mail.
      const base = (email: string) => extractBaseEmail(email.trim()).toLowerCase();
      const blocked = new Set(
        (process.env.BLACKLISTED_GUEST_EMAILS ?? "")
          .split(",")
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
      );
      const { UserRepository } = await import("@calcom/features/users/repositories/UserRepository");
      const users = await new UserRepository(prisma).findManyByEmailsWithEmailVerificationSettings({
        emails: emails.map(base),
      });
      const verified = new Set(
        users
          .filter((u) => u.requiresBookerEmailVerification === true)
          .map((u) => base(u.matchedEmail ?? u.email))
      );
      return emails.filter((email) => blocked.has(base(email)) || verified.has(base(email)));
    },
    async ownerBusy(input) {
      // Fora do expediente nao ha o que o cal.com confira por nos: aqui entra o que ele conferiria. Qualquer falha LANCA.
      const { findUsersForAvailabilityCheck } = await import(
        "@calcom/features/availability/lib/findUsersForAvailabilityCheck"
      );
      const [owner, eventType, outOfOffice] = await Promise.all([
        // Mesmo carregador da disponibilidade padrao: traz credenciais de delegacao e todos os calendarios marcados.
        findUsersForAvailabilityCheck({ where: { id: input.ownerId } }),
        prisma.eventType.findUnique({
          where: { id: input.eventTypeId },
          select: {
            beforeEventBuffer: true,
            afterEventBuffer: true,
            seatsPerTimeSlot: true,
            useEventLevelSelectedCalendars: true,
          },
        }),
        prisma.outOfOfficeEntry.findFirst({
          where: { userId: input.ownerId, start: { lt: input.end }, end: { gt: input.start } },
          select: { id: true },
        }),
      ]);
      if (!owner || !eventType) throw new Error("dono ou tipo inexistente");
      if (outOfOffice) return "out_of_office";
      // Tipo com calendarios proprios confere os dele, como a disponibilidade padrao faz.
      const selectedCalendars = eventType.useEventLevelSelectedCalendars
        ? owner.allSelectedCalendars.filter((calendar) => calendar.eventTypeId === input.eventTypeId)
        : owner.userLevelSelectedCalendars;
      const { getBusyTimesService } = await import("@calcom/features/di/containers/BusyTimes");
      const busy = await getBusyTimesService().getBusyTimes({
        credentials: owner.credentials,
        userId: input.ownerId,
        userEmail: owner.email,
        username: owner.username ?? "",
        eventTypeId: input.eventTypeId,
        startTime: input.start.toISOString(),
        endTime: input.end.toISOString(),
        beforeEventBuffer: eventType.beforeEventBuffer,
        afterEventBuffer: eventType.afterEventBuffer,
        selectedCalendars,
        seatedEvent: !!eventType.seatsPerTimeSlot,
        rescheduleUid: input.excludeUid ?? null,
        duration: Math.round((input.end.getTime() - input.start.getTime()) / 60_000),
        bypassBusyCalendarTimes: false,
        // Falha na agenda externa lanca em vez de virar "livre".
        silentlyHandleCalendarFailures: false,
        mode: "booking",
      });
      return busy.some((b) => new Date(b.start) < input.end && new Date(b.end) > input.start)
        ? "busy"
        : "free";
    },
    async createSeries(input) {
      const { createByOwnerHandler } = await import(
        "@calcom/trpc/server/routers/viewer/bookings/createByOwner.handler"
      );
      const email =
        input.attendee.email && !input.attendee.email.endsWith(PLACEHOLDER_DOMAIN)
          ? input.attendee.email
          : null;
      const digits = (input.attendee.phone ?? "").replace(/\D/g, "");
      let result: Awaited<ReturnType<typeof createByOwnerHandler>>;
      try {
        result = await createByOwnerHandler({
          ctx: { user: { id: input.ownerId, locale: "pt-BR" } },
          customTitle: input.title,
          fromAgent: true,
          input: {
            eventTypeId: input.eventTypeId,
            start: input.start,
            end: input.end,
            timeZone: input.timeZone,
            attendee: {
              name: input.attendee.name,
              email: email ?? `${digits || "sem-contato"}${PLACEHOLDER_DOMAIN}`,
              phoneNumber: input.attendee.phone,
            },
            notes: input.notes,
            notifyAttendee: !!email,
            recurrence: input.recurrence,
          },
        });
      } catch (error) {
        const { code, message, statusCode } = error as {
          code?: string;
          message?: string;
          statusCode?: number;
        };
        if (statusCode === 429) throw error;
        if (message === "agenda_new_booking_recurrence_unverified")
          throw code === "CONFLICT"
            ? new NexusAgendaIaError("series_in_progress", 409)
            : new NexusAgendaIaError("series_unverified", 502);
        if (message === "agenda_new_booking_recurrence_mismatch")
          throw new NexusAgendaIaError("series_request_mismatch", 409);
        if (message === "agenda_new_booking_recurrence_rolled_back")
          throw new NexusAgendaIaError("series_rolled_back", 409);
        if (message === "agenda_new_booking_recurrence_unavailable")
          throw new NexusAgendaIaError("recurrence_unavailable", 409);
        if (message === "agenda_new_booking_recurrence_invalid_time")
          throw new NexusAgendaIaError("recurrence_invalid_time", 422);
        if (message === ErrorCode.BookingTimeOutOfBounds)
          throw new NexusAgendaIaError("time_out_of_bounds", 422);
        if (code === "NOT_FOUND") throw new NexusAgendaIaError("not_found", 404);
        if (code === "CONFLICT") throw new NexusAgendaIaError("slot_unavailable", 409);
        throw error;
      }
      if (result.seriesState === "conflict")
        throw new NexusAgendaIaError("slot_unavailable", 409, { conflicts: result.conflicts ?? [] });
      if (!result.seriesId || (result.seriesState !== "complete" && result.seriesState !== "partial"))
        throw new NexusAgendaIaError("series_unverified", 502);
      const rows = await prisma.booking.findMany({
        where: { recurringEventId: result.seriesId, eventTypeId: input.eventTypeId, userId: input.ownerId },
        orderBy: { startTime: "asc" },
        select: { uid: true, startTime: true, endTime: true, status: true },
      });
      return {
        uid: result.uid,
        seriesId: result.seriesId,
        seriesState: result.seriesState,
        count: rows.length,
        occurrences: rows.map((row) => ({
          uid: row.uid,
          start: row.startTime.toISOString(),
          end: row.endTime.toISOString(),
          status: row.status.toLowerCase(),
        })),
        ...(result.notified === undefined ? {} : { notified: result.notified }),
      };
    },
    withProfessionalLock: withProfessionalBookingLock,
    hasProfessionalConflict: hasProfessionalBookingConflict,
    async slots(input) {
      const { getAvailableSlotsService } = await import("@calcom/features/di/containers/AvailableSlots");
      const result = await getAvailableSlotsService().getAvailableSlots({
        ctx: undefined,
        input: {
          eventTypeId: input.eventTypeId,
          startTime: input.startTime,
          endTime: input.endTime,
          timeZone: input.timeZone,
          isTeamEvent: false,
        },
      } as never);
      return (result as { slots: Record<string, { time: string }[]> }).slots;
    },
    async collectiveSlots(ownerId, input) {
      if (!scope) throw new NexusAgendaIaError("not_found", 404);
      try {
        const calendar = await resolvePublicServiceCollective(scope, ownerId, input);
        const { getAvailableSlotsService } = await import("@calcom/features/di/containers/AvailableSlots");
        const { slots } = await getAvailableSlotsService().getServiceCollectiveSlots(calendar, input);
        const current = await resolvePublicServiceCollective(scope, ownerId, input);
        if (
          current.eventTypeId !== calendar.eventTypeId ||
          current.teamId !== calendar.teamId ||
          current.hostIds.length !== calendar.hostIds.length ||
          !current.hostIds.every((id) => calendar.hostIds.includes(id))
        ) {
          throw new HttpError({ statusCode: 409, message: "agenda_new_booking_collective_stale" });
        }
        return slots;
      } catch (error) {
        if (error instanceof HttpError && [404, 409].includes(error.statusCode))
          throw new NexusAgendaIaError("not_found", 404);
        throw new NexusAgendaIaError("calendar_unavailable", 503);
      }
    },
    async collectiveRead(ownerId, input) {
      if (!scope) throw new NexusAgendaIaError("not_found", 404);
      return { booking: await readPublicCollectiveBooking(ownerId, scope, input) };
    },
    async collectiveBook(ownerId, input) {
      if (!scope) throw new NexusAgendaIaError("not_found", 404);
      const current = await readPublicCollectiveBooking(ownerId, scope, input);
      if (current) return { booking: current };
      try {
        const calendar = await resolvePublicServiceCollective(scope, ownerId, input);
        const { getRegularBookingService } = await import(
          "@calcom/features/bookings/di/RegularBookingService.container"
        );
        const { CreationSource } = await import("@calcom/prisma/enums");
        await getRegularBookingService().createBooking({
          bookingData: {
            eventTypeId: calendar.eventTypeId,
            start: input.start,
            timeZone: input.timeZone,
            language: "pt-BR",
            creationSource: CreationSource.WEBAPP,
            ...(!input.attendee.email ? { noEmail: true } : {}),
            responses: {
              name: input.attendee.name,
              email: input.attendee.email ?? `${input.attendee.phone.slice(1)}${PLACEHOLDER_DOMAIN}`,
              attendeePhoneNumber: input.attendee.phone,
              guests: [],
              ...(input.notes ? { notes: input.notes } : {}),
            },
          } as never,
          bookingMeta: {
            userId: calendar.actorId,
            hostname: "",
            internalServiceCollective: calendar,
            publicCollectiveBookingLink: {
              ...scope,
              actorId: calendar.actorId,
              publicOwnerId: ownerId,
              pageId: input.pageId,
              serviceId: input.serviceId,
              requestId: input.requestId,
              durationMinutes: input.durationMinutes,
            },
          },
        });
        const booking = await readPublicCollectiveBooking(ownerId, scope, input);
        if (!booking) throw new Error("collective_booking_unconfirmed");
        return { booking };
      } catch (error) {
        const committed = await readPublicCollectiveBooking(ownerId, scope, input);
        if (committed) return { booking: committed };
        if (error instanceof HttpError && error.statusCode === 404)
          throw new NexusAgendaIaError("not_found", 404);
        if (error instanceof HttpError && error.statusCode === 409)
          throw new NexusAgendaIaError("slot_unavailable", 409);
        if (
          error instanceof Error &&
          (error.message === ErrorCode.FixedHostsUnavailableForBooking ||
            error.message === ErrorCode.NoAvailableUsersFound ||
            error.message.includes("nexus_time_conflict"))
        ) {
          throw new NexusAgendaIaError("slot_unavailable", 409);
        }
        throw error;
      }
    },
    async createBooking(input) {
      const { getRegularBookingService } = await import(
        "@calcom/features/bookings/di/RegularBookingService.container"
      );
      const { CreationSource } = await import("@calcom/prisma/enums");
      const booking = await getRegularBookingService().createBooking({
        bookingData: {
          eventTypeId: input.eventTypeId,
          start: input.start,
          timeZone: input.timeZone,
          language: "pt-BR",
          // A marca de horario personalizado so nasce aqui, do `relaxed` decidido pelo servidor; nunca vem do corpo do pedido.
          metadata: { nexusOrigin: "agenda_ia", ...(input.relaxed ? { nexusCustomEnd: "true" } : {}) },
          creationSource: CreationSource.WEBAPP,
          ...(input.noEmail ? { noEmail: true } : {}),
          ...(input.rescheduleUid ? { rescheduleUid: input.rescheduleUid } : {}),
          // Horario personalizado: o fim vai no corpo; so e aceito com as marcas de `relaxed` (abaixo).
          ...(input.end ? { end: input.end } : {}),
          responses: {
            name: input.name,
            email: input.email,
            guests: input.guests ?? [],
            ...(input.phone ? { attendeePhoneNumber: input.phone } : {}),
            ...(input.notes ? { notes: input.notes } : {}),
          },
        } as never,
        bookingMeta: {
          userId: input.ownerId,
          hostname: "",
          // So quando a duracao ou o horario fogem do padrao do tipo (agendaIa.ts decide). Aqui o expediente deixa de valer,
          // e SO ele: antes disso o servidor conferiu, sob o trava do profissional, reservas (como organizador ou participante),
          // agenda externa, intervalos, retencao de Pix, ausencia e tipo com vagas. Antecedencia e janela seguem valendo.
          // Tipo com limites ou agenda de restricao nem chega aqui (eventTypePolicy). Feriado conta como expediente.
          ...(input.relaxed ? { allowCustomLength: true, skipAvailabilityCheck: true } : {}),
          ...(input.title ? { customTitle: input.title } : {}),
          ...(input.status === "unconfirmed" ? { forceUnconfirmed: true } : {}),
        },
      });
      return { uid: booking.uid ?? null };
    },
    async cancelBooking(input) {
      const { default: handleCancelBooking } = await import(
        "@calcom/features/bookings/lib/handleCancelBooking"
      );
      let result: { success?: boolean };
      try {
        result = await handleCancelBooking({
          bookingData: {
            uid: input.uid,
            cancellationReason: input.reason ?? "Cancelado pelo atendimento",
            cancelledBy: undefined,
          } as never,
          userId: input.ownerId,
        });
      } catch (e) {
        // Reserva ja cancelada, evento encerrado ou cancelamento desligado: recusa de dominio, nao falha do servidor.
        const status = (e as { statusCode?: unknown })?.statusCode;
        if (status === 400 || status === 404) return { success: false };
        throw e;
      }
      return { success: !!result.success };
    },
    async decideBooking({ ownerId, uid, decision, now }) {
      if (!scope || !decisionDeliveryReady())
        throw new NexusAgendaIaError("booking_decision_unavailable", 409);
      const status = decision === "confirm" ? "ACCEPTED" : "REJECTED";
      const triggerEvent = decision === "confirm" ? "BOOKING_CREATED" : "BOOKING_REJECTED";
      const attemptId = randomUUID();
      let prepared: { id: number; undo: (retainedUids: readonly string[]) => Promise<void> } | undefined;
      const write = prisma.$transaction(
        async (tx) => {
          if (decision === "confirm") {
            // Keep the same owner lock as the booking-write trigger; take it before reading the booking.
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(19590530, ${ownerId}::integer)::text`;
          }
          const where = { uid, userId: ownerId };
          const row = await tx.booking.findFirst({
            where,
            select: {
              ...decisionSelect,
              id: true,
              updatedAt: true,
              status: true,
              eventTypeId: true,
              title: true,
              startTime: true,
              endTime: true,
              location: true,
              fromReschedule: true,
              metadata: true,
              attendees: {
                select: { name: true, email: true, phoneNumber: true, timeZone: true },
                orderBy: { id: "asc" },
                take: 1,
              },
              user: { select: { name: true } },
            },
          });
          if (!row) throw new NexusAgendaIaError("not_found", 404);
          const metadata = jsonObject(row.metadata);
          const result = {
            uid,
            status: status === "ACCEPTED" ? ("accepted" as const) : ("rejected" as const),
          };
          if (row.status === status && metadata?.nexusOperatorDecision === decision) return result;
          if (
            !row.eventTypeId ||
            row.status !== "PENDING" ||
            row.startTime <= now ||
            !row.attendees.length ||
            !decisionEligible(row, ownerId)
          )
            throw new NexusAgendaIaError("booking_decision_unavailable", 409);

          if (decision === "confirm") {
            await requireOwnerFree(deps, {
              ownerId,
              eventTypeId: row.eventTypeId,
              start: row.startTime,
              end: row.endTime,
              excludeUid: uid,
            });
          }
          const webhook = await scopedDecisionWebhook(tx, scope, ownerId, row.eventTypeId, [triggerEvent]);
          if (!webhook) throw new NexusAgendaIaError("calendar_unavailable", 503);
          const updated = await tx.booking
            .updateMany({
              where: {
                ...where,
                id: row.id,
                status: "PENDING",
                updatedAt: row.updatedAt,
                metadata: { equals: metadata ?? {} },
                paid: false,
                payment: { none: {} },
              },
              data: { status, metadata: { ...metadata, nexusOperatorDecision: decision } },
            })
            .catch((error: unknown) => {
              if (String(error).includes("nexus_time_conflict"))
                throw new NexusAgendaIaError("slot_unavailable", 409);
              throw error;
            });
          if (updated.count !== 1) throw new NexusAgendaIaError("booking_decision_unavailable", 409);

          const enqueueDecision = async (event?: {
            bookerUrl: string;
            meetingUrl: string;
            location?: string | null;
          }) => {
            await tx.task.create({
              data: {
                type: "sendWebhook",
                referenceUid: `agenda-operator-decision:${uid}`,
                maxAttempts: 8,
                payload: JSON.stringify({
                  secretKey: null,
                  webhookId: webhook.id,
                  triggerEvent,
                  createdAt: now.toISOString(),
                  webhook,
                  data: {
                    uid,
                    bookingId: row.id,
                    eventTypeId: row.eventTypeId,
                    status,
                    title: row.title,
                    startTime: row.startTime.toISOString(),
                    endTime: row.endTime.toISOString(),
                    location: event ? event.meetingUrl || event.location : row.location,
                    bookerUrl: event?.bookerUrl,
                    ...(event && row.fromReschedule ? { rescheduleUid: row.fromReschedule } : {}),
                    attendees: row.attendees,
                    organizer: { name: row.user?.name },
                    metadata: {
                      nexusRequestedByOperator: "true",
                      ...(event?.meetingUrl ? { videoCallUrl: event.meetingUrl } : {}),
                    },
                  },
                }),
              },
            });
          };

          if (decision === "confirm") {
            const [
              { CalendarEventBuilder },
              { selectStatementToGetBookingForCalEventBuilder },
              { handleConfirmation },
              { getUsersCredentialsIncludeServiceAccountKey },
              { getAllCredentialsIncludeServiceAccountKey },
              { getLocationValueForDB },
              { distributedTracing },
            ] = await Promise.all([
              import("@calcom/features/CalendarEventBuilder"),
              import("@calcom/features/bookings/repositories/BookingRepository"),
              import("@calcom/features/bookings/lib/handleConfirmation"),
              import("@calcom/app-store/delegationCredential"),
              import("@calcom/features/bookings/lib/getAllCredentialsForUsersOnEvent/getAllCredentials"),
              import("@calcom/app-store/locations"),
              import("@calcom/lib/tracing/factory"),
            ]);
            const booking = await tx.booking.findUnique({
              where: { id: row.id },
              select: selectStatementToGetBookingForCalEventBuilder,
            });
            if (!booking?.user || !booking.eventType)
              throw new NexusAgendaIaError("calendar_unavailable", 503);
            const { user } = booking;
            const builder = await CalendarEventBuilder.fromBooking(booking, {
              conferenceCredentialId: getLocationValueForDB(
                booking.location ?? "",
                (row.eventType?.locations as LocationObject[]) || []
              ).conferenceCredentialId,
            });
            const credentials = await getAllCredentialsIncludeServiceAccountKey(
              { ...user, credentials: await getUsersCredentialsIncludeServiceAccountKey(user) },
              { ...booking.eventType, metadata: booking.eventType.metadata as EventTypeMetadata }
            );
            await handleConfirmation({
              user: { ...user, credentials },
              evt: builder.build(),
              prisma: tx,
              bookingId: booking.id,
              booking,
              emailsEnabled: false,
              operatorDecision: {
                attemptId,
                enqueueWebhook: enqueueDecision,
                onPrepared: (undo) => {
                  prepared = { id: row.id, undo };
                },
              },
              traceContext: distributedTracing.createTrace("agenda_operator_confirmation", {
                meta: { bookingUid: uid, userId: ownerId },
              }),
            });
          } else {
            await enqueueDecision();
          }
          return result;
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 25_000 }
      );
      return write.catch(async (error: unknown) => {
        const attempt = prepared;
        if (!attempt) throw error;
        // Losing the commit acknowledgement does not imply rollback. Serialize this
        // read with retries and never remove references retained by a later confirmation.
        const committed = await prisma.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(19590530, ${ownerId}::integer)::text`;
            const current = await tx.booking.findFirst({
              where: { id: attempt.id, uid, userId: ownerId },
              select: { status: true, metadata: true, references: { select: { uid: true } } },
            });
            if (!current) return false;
            const metadata = jsonObject(current.metadata);
            if (metadata?.nexusConfirmationAttempt === attemptId)
              return current.status === "ACCEPTED" && metadata.nexusOperatorDecision === "confirm";
            await attempt.undo(current.references.map((ref) => ref.uid));
            return false;
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 25_000 }
        );
        if (committed) return { uid, status: "accepted" as const };
        throw error;
      });
    },
    async updateBooking(input) {
      const row = await prisma.booking.findFirst({
        where: { uid: input.uid, userId: input.ownerId },
        select: { id: true, responses: true, attendees: { select: { id: true, email: true } } },
      });
      if (!row) throw new NexusAgendaIaError("not_found", 404);
      const owner = await prisma.user.findUniqueOrThrow({
        where: { id: input.ownerId },
        select: { id: true, email: true, uuid: true },
      });
      const user = { ...owner, organizationId: null };
      const textChanged = input.title !== undefined || input.notes !== undefined;
      if (textChanged) {
        const responses =
          row.responses && typeof row.responses === "object" && !Array.isArray(row.responses)
            ? row.responses
            : {};
        await prisma.booking.update({
          where: { id: row.id },
          data: {
            ...(input.title !== undefined ? { title: input.title } : {}),
            ...(input.notes !== undefined
              ? { description: input.notes, responses: { ...responses, notes: input.notes } }
              : {}),
          },
        });
      }
      // Os servicos da casa gravam, atualizam a agenda externa e avisam so quem entrou ou saiu.
      if (input.addGuests.length || input.removeGuests.length) {
        const { getBookingAttendeesService } = await import(
          "@calcom/features/bookings/di/BookingAttendeesService.container"
        );
        const service = getBookingAttendeesService();
        for (const email of input.removeGuests) {
          const attendee = row.attendees.find((item) => item.email === email);
          if (attendee) await service.removeAttendee({ bookingId: row.id, attendeeId: attendee.id, user });
        }
        for (const email of input.addGuests)
          await service.addAttendee({ bookingId: row.id, attendee: { email }, user });
      } else if (textChanged) {
        const {
          buildCalendarEvent,
          getBooking,
          getOrganizerData,
          prepareAttendeesList,
          updateCalendarEvent,
        } = await import("@calcom/trpc/server/routers/viewer/bookings/addGuests.handler");
        const booking = await getBooking(row.id);
        const evt = await buildCalendarEvent(
          booking,
          await getOrganizerData(booking.userId),
          await prepareAttendeesList(booking.attendees)
        );
        await updateCalendarEvent(booking, evt);
      }
    },
    async markAttendance(input) {
      const { prepareAttendanceWebhook } = await import("./teamEventTypes");
      if (
        !scope ||
        !input.eventTypeId ||
        !(await prepareAttendanceWebhook(scope, input.ownerId, input.eventTypeId))
      ) {
        throw new NexusAgendaIaError("calendar_unavailable", 503);
      }
      const { default: handleMarkNoShow } = await import("@calcom/features/handleMarkNoShow");
      const result = await handleMarkNoShow(
        {
          bookingUid: input.uid,
          attendees: [{ email: input.email, noShow: input.noShow }],
          userId: input.ownerId,
        },
        (attendeeId) =>
          prisma.$transaction(
            async (tx) => {
              const booking = await tx.booking.findFirst({
                where: {
                  uid: input.uid,
                  userId: input.ownerId,
                  status: "ACCEPTED",
                  eventTypeId: input.eventTypeId,
                  startTime: { lte: new Date() },
                },
                select: {
                  id: true,
                  updatedAt: true,
                  metadata: true,
                  attendees: { select: { id: true }, orderBy: { id: "asc" }, take: 1 },
                },
              });
              if (!booking || booking.attendees[0]?.id !== attendeeId)
                throw new NexusAgendaIaError("failed", 409);
              const metadata = jsonObject(booking.metadata);
              if (booking.metadata !== null && !metadata) throw new NexusAgendaIaError("failed", 409);
              // noShow defaults to false. Only an explicit attendance decision marks a booker as present.
              const changed = await tx.booking.updateMany({
                where: { id: booking.id, status: "ACCEPTED", updatedAt: booking.updatedAt },
                data: { metadata: { ...metadata, nexusAttendedBookerId: input.noShow ? null : attendeeId } },
              });
              if (changed.count !== 1) throw new NexusAgendaIaError("failed", 409);
              const saved = await tx.attendee.update({
                where: { id: attendeeId, bookingId: booking.id, email: input.email },
                data: { noShow: input.noShow },
                select: { email: true, noShow: true },
              });
              if (saved.noShow !== input.noShow) throw new NexusAgendaIaError("failed", 409);
              return { email: saved.email, noShow: input.noShow };
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
          )
      );
      return result.attendees?.find((attendee) => attendee.email === input.email)?.noShow ?? null;
    },
    async bookingStates(ownerId, uids) {
      if (!scope) throw new NexusAgendaIaError("not_found", 404);
      const states = {
        ACCEPTED: "accepted",
        PENDING: "pending",
        CANCELLED: "cancelled",
        REJECTED: "rejected",
      } as const;
      const rows = await prisma.booking.findMany({
        where: { userId: ownerId, uid: { in: uids } },
        take: 50,
        select: {
          uid: true,
          title: true,
          status: true,
          metadata: true,
          rescheduled: true,
          eventType: { select: { seatsPerTimeSlot: true } },
          attendees: {
            orderBy: { id: "asc" },
            take: 1,
            select: { id: true, email: true, phoneNumber: true, noShow: true },
          },
        },
      });
      return rows.flatMap((row) => {
        // A seat is not a booking-wide decision. Keep the per-contact projection for shared slots.
        const booker = row.attendees[0];
        if (!booker || row.eventType?.seatsPerTimeSlot || !Object.hasOwn(states, row.status)) return [];
        const key = nexusBookingStatusKey(row);
        const attendance =
          key === "agenda_booking_no_show"
            ? "noshow"
            : key === "agenda_booking_attended"
              ? "showed"
              : undefined;
        return [
          {
            uid: row.uid,
            title: row.title,
            status: states[row.status as keyof typeof states],
            attendee: { email: booker.email, phone: booker.phoneNumber },
            attendance,
          },
        ];
      });
    },
    async findBookings(input) {
      const phoneDigits = input.phone?.replace(/^\+/, "");
      const phoneVariants = phoneDigits ? [phoneDigits, `+${phoneDigits}`] : [];
      const rows = await prisma.booking.findMany({
        where: {
          userId: input.ownerId,
          ...(input.uid
            ? { uid: input.uid }
            : { status: { in: ["ACCEPTED", "PENDING"] }, endTime: { gte: input.now } }),
          ...(input.email || input.phone
            ? {
                attendees: {
                  some: {
                    OR: [
                      ...(input.email
                        ? [{ email: { equals: input.email, mode: "insensitive" as const } }]
                        : []),
                      ...(phoneVariants.length ? [{ phoneNumber: { in: phoneVariants } }] : []),
                    ],
                  },
                },
              }
            : {}),
        },
        orderBy: { startTime: "asc" },
        take: 20,
        select: {
          ...decisionSelect,
          uid: true,
          startTime: true,
          endTime: true,
          status: true,
          title: true,
          description: true,
          eventTypeId: true,
          metadata: true,
          attendees: { select: { name: true, email: true, phoneNumber: true }, orderBy: { id: "asc" } },
        },
      });
      const eligibleTypes = new Set(
        rows.flatMap((row) =>
          row.eventTypeId &&
          row.status === "PENDING" &&
          row.startTime > input.now &&
          row.attendees.length &&
          decisionEligible(row, input.ownerId)
            ? [row.eventTypeId]
            : []
        )
      );
      const decisionWebhooks = new Map(
        scope && decisionDeliveryReady()
          ? await Promise.all(
              Array.from(eligibleTypes).map(
                async (id) =>
                  [
                    id,
                    await scopedDecisionWebhook(prisma, scope, input.ownerId, id, [
                      "BOOKING_CREATED",
                      "BOOKING_REJECTED",
                    ]),
                  ] as const
              )
            )
          : []
      );
      return rows.map((row): AgendaIaBooking => {
        const a = row.attendees[0];
        return {
          uid: row.uid,
          startTime: row.startTime.toISOString(),
          endTime: row.endTime.toISOString(),
          status: String(row.status).toLowerCase(),
          title: row.title,
          eventTypeId: row.eventTypeId,
          attendee: a
            ? { name: a.name, email: a.email, ...(a.phoneNumber ? { phone: a.phoneNumber } : {}) }
            : null,
          ...(row.description ? { notes: row.description } : {}),
          guests: row.attendees.slice(1).map((guest) => guest.email),
          clinicalReturn: metadataStrings(row.metadata)?.nexusClinicalReturnCorrelation !== undefined,
          customLength: metadataStrings(row.metadata)?.nexusCustomEnd === "true",
          canDecide: Boolean(
            row.eventTypeId &&
              row.status === "PENDING" &&
              row.startTime > input.now &&
              row.attendees.length &&
              decisionEligible(row, input.ownerId) &&
              decisionWebhooks.get(row.eventTypeId)
          ),
        };
      });
    },
  };
  return deps;
}

function metadataStrings(value: Prisma.JsonValue | null): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string"
  );
  return Object.fromEntries(entries);
}

const clinicalBookingSelect = {
  uid: true,
  startTime: true,
  endTime: true,
  createdAt: true,
  eventTypeId: true,
  status: true,
  metadata: true,
} as const;

function toClinicalBooking(row: {
  uid: string;
  startTime: Date;
  endTime: Date;
  createdAt: Date;
  eventTypeId: number | null;
  status: string;
  metadata: Prisma.JsonValue;
}): ClinicalReturnBooking {
  return {
    uid: row.uid,
    startTime: row.startTime.toISOString(),
    endTime: row.endTime.toISOString(),
    createdAt: row.createdAt.toISOString(),
    eventTypeId: row.eventTypeId,
    status: String(row.status).toLowerCase(),
    metadata: metadataStrings(row.metadata),
  };
}

export function createClinicalReturnDeps(): ClinicalReturnDeps {
  return {
    async resolveEventType(input) {
      const rows = await prisma.eventType.findMany({
        where: {
          userId: input.ownerId,
          metadata: { path: ["nexusServiceId"], equals: input.serviceRef },
        },
        select: { id: true, length: true },
        orderBy: { id: "asc" },
        take: 2,
      });
      if (rows.length !== 1) return null;
      return { id: rows[0].id, lengthMinutes: rows[0].length };
    },
    async slots(input) {
      const start = dayjs.tz(input.date, input.timeZone).startOf("day");
      const end = start.add(1, "day");
      const { getAvailableSlotsService } = await import("@calcom/features/di/containers/AvailableSlots");
      const result = await getAvailableSlotsService().getAvailableSlots({
        ctx: undefined,
        input: {
          eventTypeId: input.eventTypeId,
          startTime: start.toISOString(),
          endTime: end.toISOString(),
          timeZone: input.timeZone,
          isTeamEvent: false,
        },
      } as never);
      return Object.values((result as { slots: Record<string, { time: string }[]> }).slots)
        .flat()
        .map((slot) => slot.time);
    },
    async withClinicalReturnLock(input, action) {
      const lockKeys = [
        `nexus-agenda-correlation:${input.tenantId}:${input.workspaceKey}:${input.correlationId}`,
        professionalBookingLockKey(input.ownerId),
      ].sort();
      return prisma.$transaction(
        async (tx) => {
          for (const lockKey of lockKeys) {
            // ::text: a funcao devolve void e o $queryRaw do Prisma nao desserializa void (500 em toda reserva).
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))::text`;
          }
          return action();
        },
        {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          maxWait: 10_000,
          timeout: 30_000,
        }
      );
    },
    async findByRequest(input) {
      const row = await prisma.booking.findFirst({
        where: {
          AND: [
            { metadata: { path: ["nexusClinicalReturnTenant"], equals: input.tenantId } },
            { metadata: { path: ["nexusClinicalReturnWorkspace"], equals: input.workspaceKey } },
            { metadata: { path: ["nexusClinicalReturnCorrelation"], equals: input.correlationId } },
            { metadata: { path: ["nexusClinicalReturnRequest"], equals: input.requestId } },
          ],
        },
        select: clinicalBookingSelect,
        orderBy: { createdAt: "desc" },
      });
      return row ? toClinicalBooking(row) : null;
    },
    async findLatest(input) {
      const row = await prisma.booking.findFirst({
        where: {
          AND: [
            { metadata: { path: ["nexusClinicalReturnTenant"], equals: input.tenantId } },
            { metadata: { path: ["nexusClinicalReturnWorkspace"], equals: input.workspaceKey } },
            { metadata: { path: ["nexusClinicalReturnCorrelation"], equals: input.correlationId } },
          ],
        },
        select: clinicalBookingSelect,
        orderBy: { createdAt: "desc" },
      });
      return row ? toClinicalBooking(row) : null;
    },
    async findByUid(uid) {
      const row = await prisma.booking.findUnique({ where: { uid }, select: clinicalBookingSelect });
      return row ? toClinicalBooking(row) : null;
    },
    hasProfessionalConflict: hasProfessionalBookingConflict,
    async createBooking(input) {
      const { getRegularBookingService } = await import(
        "@calcom/features/bookings/di/RegularBookingService.container"
      );
      const { CreationSource } = await import("@calcom/prisma/enums");
      const realEmail = input.attendee.email?.endsWith(PLACEHOLDER_DOMAIN) ? null : input.attendee.email;
      const digits = (input.attendee.phone ?? "").replace(/\D/g, "");
      const booking = await getRegularBookingService().createBooking({
        bookingData: {
          eventTypeId: input.eventTypeId,
          start: input.start,
          timeZone: input.timeZone,
          language: "pt-BR",
          metadata: input.metadata,
          creationSource: CreationSource.WEBAPP,
          ...(!realEmail ? { noEmail: true } : {}),
          ...(input.rescheduleUid ? { rescheduleUid: input.rescheduleUid } : {}),
          responses: {
            name: input.attendee.name,
            email: realEmail ?? `${digits || "sem-contato"}${PLACEHOLDER_DOMAIN}`,
            guests: [],
            ...(input.attendee.phone ? { attendeePhoneNumber: input.attendee.phone } : {}),
          },
        } as never,
        bookingMeta: { userId: input.ownerId, hostname: "" },
      });
      return { uid: booking.uid ?? null };
    },
  };
}

const commonBookingSelect = {
  ...clinicalBookingSelect,
  updatedAt: true,
  attendees: { select: { name: true, email: true, phoneNumber: true }, take: 1 },
} as const;

function toCommonBooking(row: {
  uid: string;
  startTime: Date;
  endTime: Date;
  createdAt: Date;
  updatedAt: Date | null;
  eventTypeId: number | null;
  status: string;
  metadata: Prisma.JsonValue;
  attendees: { name: string; email: string; phoneNumber: string | null }[];
}): CommonAppointmentBooking {
  const attendee = row.attendees[0];
  return {
    ...toClinicalBooking(row),
    updatedAt: (row.updatedAt ?? row.createdAt).toISOString(),
    attendee: attendee
      ? {
          name: attendee.name,
          ...(attendee.email.endsWith(PLACEHOLDER_DOMAIN) ? {} : { email: attendee.email }),
          ...(attendee.phoneNumber ? { phone: attendee.phoneNumber } : {}),
        }
      : null,
  };
}

export function createCommonAppointmentDeps(): CommonAppointmentDeps {
  return {
    async resolveEventType(input) {
      const rows = await prisma.eventType.findMany({
        where: { userId: input.ownerId, metadata: { path: ["nexusServiceId"], equals: input.serviceRef } },
        select: { id: true, length: true },
        orderBy: { id: "asc" },
        take: 2,
      });
      return rows.length === 1 ? { id: rows[0].id, lengthMinutes: rows[0].length } : null;
    },
    async slots(input) {
      const start = dayjs.tz(input.date, input.timeZone).startOf("day");
      const { getAvailableSlotsService } = await import("@calcom/features/di/containers/AvailableSlots");
      const value = await getAvailableSlotsService().getAvailableSlots({
        ctx: undefined,
        input: {
          eventTypeId: input.eventTypeId,
          startTime: start.toISOString(),
          endTime: start.add(1, "day").toISOString(),
          timeZone: input.timeZone,
          isTeamEvent: false,
        },
      } as never);
      return Object.values((value as { slots: Record<string, { time: string }[]> }).slots)
        .flat()
        .map((slot) => slot.time);
    },
    withProfessionalLock: withProfessionalBookingLock,
    hasProfessionalConflict: hasProfessionalBookingConflict,
    async findByRequest(input) {
      const row = await prisma.booking.findFirst({
        where: {
          userId: input.ownerId,
          AND: [
            { metadata: { path: ["nexusAppointmentTenant"], equals: input.tenantId } },
            { metadata: { path: ["nexusAppointmentWorkspace"], equals: input.workspaceKey } },
            { metadata: { path: [input.requestKey], equals: input.requestId } },
          ],
        },
        select: commonBookingSelect,
        orderBy: { createdAt: "desc" },
      });
      return row ? toCommonBooking(row) : null;
    },
    async findByUid(input) {
      const row = await prisma.booking.findFirst({
        where: { uid: input.uid, userId: input.ownerId },
        select: commonBookingSelect,
      });
      return row ? toCommonBooking(row) : null;
    },
    async createBooking(input) {
      const { getRegularBookingService } = await import(
        "@calcom/features/bookings/di/RegularBookingService.container"
      );
      const { CreationSource } = await import("@calcom/prisma/enums");
      const realEmail = input.attendee.email?.endsWith(PLACEHOLDER_DOMAIN) ? null : input.attendee.email;
      const digits = (input.attendee.phone ?? "").replace(/\D/g, "");
      const booking = await getRegularBookingService().createBooking({
        bookingData: {
          eventTypeId: input.eventTypeId,
          start: input.start,
          timeZone: input.timeZone,
          language: "pt-BR",
          metadata: input.metadata,
          creationSource: CreationSource.WEBAPP,
          ...(!realEmail ? { noEmail: true } : {}),
          ...(input.rescheduleUid ? { rescheduleUid: input.rescheduleUid } : {}),
          responses: {
            name: input.attendee.name,
            email: realEmail ?? `${digits || "sem-contato"}${PLACEHOLDER_DOMAIN}`,
            guests: [],
            ...(input.attendee.phone ? { attendeePhoneNumber: input.attendee.phone } : {}),
          },
        } as never,
        bookingMeta: { userId: input.ownerId, hostname: "" },
      });
      return { uid: booking.uid ?? null };
    },
    async markRequest(input) {
      await prisma.booking.update({ where: { uid: input.uid }, data: { metadata: input.metadata } });
    },
    async cancelBooking(input) {
      const { default: handleCancelBooking } = await import(
        "@calcom/features/bookings/lib/handleCancelBooking"
      );
      const value = await handleCancelBooking({
        bookingData: {
          uid: input.uid,
          cancellationReason: input.reason ?? "Cancelado pelo atendimento",
          cancelledBy: undefined,
        } as never,
        userId: input.ownerId,
      });
      return { success: !!value.success };
    },
  };
}
