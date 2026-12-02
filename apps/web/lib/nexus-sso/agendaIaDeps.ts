// Criado: 2026-11-02 BRT. Ligacao real das operacoes da IA com o cal.com (slots, reserva, cancelamento, Prisma).
// Imports tardios: carregar o servico de reserva no topo puxaria a cadeia inteira de apps.

import dayjs from "@calcom/dayjs";
import prisma from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";
import type { AgendaIaBooking, AgendaIaDeps } from "./agendaIa";
import { PLACEHOLDER_DOMAIN } from "./agendaIa";
import type { ClinicalReturnBooking, ClinicalReturnDeps } from "./clinicalReturn";
import type { CommonAppointmentBooking, CommonAppointmentDeps } from "./commonAppointment";

export function createAgendaIaDeps(): AgendaIaDeps {
  return {
    async eventTypeOwner(eventTypeId) {
      const row = await prisma.eventType.findUnique({ where: { id: eventTypeId }, select: { userId: true } });
      return row?.userId ?? null;
    },
    async eventTypeDuration(eventTypeId) {
      const row = await prisma.eventType.findUnique({ where: { id: eventTypeId }, select: { length: true } });
      return row?.length ?? null;
    },
    withProfessionalLock,
    hasProfessionalConflict,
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
          metadata: { nexusOrigin: "agenda_ia" },
          creationSource: CreationSource.WEBAPP,
          ...(input.noEmail ? { noEmail: true } : {}),
          ...(input.rescheduleUid ? { rescheduleUid: input.rescheduleUid } : {}),
          responses: {
            name: input.name,
            email: input.email,
            guests: [],
            ...(input.phone ? { attendeePhoneNumber: input.phone } : {}),
            ...(input.notes ? { notes: input.notes } : {}),
          },
        } as never,
        // Sem skip: a IA respeita disponibilidade, limites e antecedencia como a pagina publica.
        bookingMeta: { userId: input.ownerId, hostname: "" },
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
          uid: true,
          startTime: true,
          endTime: true,
          status: true,
          title: true,
          eventTypeId: true,
          metadata: true,
          attendees: { select: { name: true, email: true, phoneNumber: true }, take: 1 },
        },
      });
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
          clinicalReturn: metadataStrings(row.metadata)?.nexusClinicalReturnCorrelation !== undefined,
        };
      });
    },
  };
}

function metadataStrings(value: Prisma.JsonValue | null): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string"
  );
  return Object.fromEntries(entries);
}

async function withProfessionalLock<T>(ownerId: number, action: () => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      const lockKey = `nexus-agenda-professional:${ownerId}`;
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      return action();
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 30_000,
    }
  );
}

async function hasProfessionalConflict(input: {
  ownerId: number;
  start: Date;
  end: Date;
  excludeUid?: string;
}): Promise<boolean> {
  const count = await prisma.booking.count({
    where: {
      userId: input.ownerId,
      status: { in: ["ACCEPTED", "PENDING"] },
      startTime: { lt: input.end },
      endTime: { gt: input.start },
      ...(input.excludeUid ? { uid: { not: input.excludeUid } } : {}),
    },
  });
  return count > 0;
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
        `nexus-agenda-professional:${input.ownerId}`,
      ].sort();
      return prisma.$transaction(
        async (tx) => {
          for (const lockKey of lockKeys) {
            await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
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
    async findCurrent(input) {
      const row = await prisma.booking.findFirst({
        where: {
          status: { in: ["ACCEPTED", "PENDING"] },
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
    hasProfessionalConflict,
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
    withProfessionalLock,
    hasProfessionalConflict,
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
