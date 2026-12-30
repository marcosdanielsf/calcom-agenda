// Criado: 2026-12-06 05:59 BRT. Hold pago do motor nativo e ponte S2S com o checkout Nexus.
import { createHash, createHmac } from "node:crypto";
import process from "node:process";
import {
  bookingConflictBuffersSelect,
  bookingConflictSearchRange,
  bookingIntervalsOverlap,
} from "@calcom/features/bookings/lib/nexusProcessing";
import { HttpError } from "@calcom/lib/http-error";
import prisma from "@calcom/prisma";
import type { Prisma } from "@calcom/prisma/client";
import { BookingStatus } from "@calcom/prisma/enums";
import { z } from "zod";

const opaqueReference = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const scopeSchema = z.object({ tenantId: z.string().uuid(), workspaceKey: z.string().min(1).max(100) });
export const nexusPaymentCallbackSchema = z
  .object({
    bookingUid: z.string().min(10).max(100),
    checkoutReference: opaqueReference,
    paidAt: z.string().datetime({ offset: true }),
  })
  .strict();

type Scope = z.infer<typeof scopeSchema>;
type Callback = z.infer<typeof nexusPaymentCallbackSchema>;
type JsonMap = Record<string, Prisma.JsonValue>;

const sessionSchema = z
  .object({
    status: z.literal("awaiting_payment"),
    checkoutSlug: opaqueReference,
    reference: opaqueReference,
    amountCents: z.number().int().positive(),
    expiresAt: z.string().datetime({ offset: true }),
    checkoutUrl: z.string().max(500),
  })
  .strict();

function metadataMap(value: Prisma.JsonValue | null | undefined): JsonMap {
  const map: JsonMap = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return map;
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) map[key] = entry;
  }
  return map;
}

function paymentMetadata(value: Prisma.JsonValue | null | undefined) {
  const metadata = metadataMap(value);
  return {
    map: metadata,
    requiresPayment: metadata.requiresBookingPayment === true,
    serviceId: typeof metadata.nexusServiceId === "string" ? metadata.nexusServiceId : null,
    paymentServiceId:
      typeof metadata.nexusPaymentServiceId === "string" ? metadata.nexusPaymentServiceId : null,
    referenceHash:
      typeof metadata.nexusPaymentCheckoutReferenceHash === "string"
        ? metadata.nexusPaymentCheckoutReferenceHash
        : null,
    expiresAt: typeof metadata.nexusPaymentExpiresAt === "string" ? metadata.nexusPaymentExpiresAt : null,
    confirmationState:
      typeof metadata.nexusPaymentConfirmationState === "string"
        ? metadata.nexusPaymentConfirmationState
        : null,
    confirmationStartedAt:
      typeof metadata.nexusPaymentConfirmationStartedAt === "string"
        ? metadata.nexusPaymentConfirmationStartedAt
        : null,
    unplacedReason:
      metadata.nexusPaymentUnplacedReason === "booking_expired" ||
      metadata.nexusPaymentUnplacedReason === "slot_unavailable"
        ? metadata.nexusPaymentUnplacedReason
        : null,
  };
}

function fail(statusCode: number, message: string, data?: Record<string, unknown>): never {
  throw new HttpError({ statusCode, message, data });
}

function configuredWebhookUrl(): URL {
  let url: URL;
  try {
    url = new URL(process.env.NEXUS_AGENDA_MOTOR_WEBHOOK_URL ?? "");
  } catch {
    return fail(503, "Checkout indisponível");
  }
  const local = process.env.NODE_ENV !== "production" && url.hostname === "127.0.0.1";
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.hash || url.search) {
    return fail(503, "Checkout indisponível");
  }
  return url;
}

export async function resolveNexusPaymentScope(
  eventTypeId: number
): Promise<Scope & { secret: string; origin: string }> {
  const configured = configuredWebhookUrl();
  const base = `${configured.origin}${configured.pathname}`;
  const webhook = await prisma.webhook.findFirst({
    where: { eventTypeId, active: true, subscriberUrl: { startsWith: base } },
    orderBy: { createdAt: "asc" },
    select: { subscriberUrl: true, secret: true },
  });
  if (!webhook?.secret) return fail(503, "Checkout indisponível");
  let stored: URL;
  try {
    stored = new URL(webhook.subscriberUrl);
  } catch {
    return fail(503, "Checkout indisponível");
  }
  if (stored.origin !== configured.origin || stored.pathname !== configured.pathname) {
    return fail(503, "Checkout indisponível");
  }
  const scope = scopeSchema.safeParse({
    tenantId: stored.searchParams.get("tenant"),
    workspaceKey: stored.searchParams.get("workspace"),
  });
  if (!scope.success) return fail(503, "Checkout indisponível");
  return { ...scope.data, secret: webhook.secret, origin: configured.origin };
}

function validCheckoutUrl(value: string, checkoutSlug: string, reference: string, origin: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const fragment = Array.from(new URLSearchParams(url.hash.slice(1)).entries());
  return (
    url.origin === origin &&
    url.pathname === `/checkout/${checkoutSlug}` &&
    url.search === "" &&
    fragment.length === 1 &&
    fragment[0][0] === "reserva" &&
    fragment[0][1] === reference
  );
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function requestKeyHash(requestKey: unknown): string {
  if (typeof requestKey !== "string" || !/^[A-Za-z0-9_-]{16,200}$/.test(requestKey)) {
    return fail(400, "Tentativa de pagamento inválida");
  }
  return sha256(requestKey);
}

export async function createNexusBookingPaymentSession(bookingUid: string, requestKey: unknown) {
  let booking = await prisma.booking.findUnique({
    where: { uid: bookingUid },
    select: {
      id: true,
      uid: true,
      status: true,
      idempotencyKey: true,
      createdAt: true,
      startTime: true,
      endTime: true,
      metadata: true,
      eventType: { select: { id: true, metadata: true } },
    },
  });
  const eventMetadata = paymentMetadata(booking?.eventType?.metadata);
  const currentPayment = paymentMetadata(booking?.metadata);
  if (!booking || (!currentPayment.requiresPayment && !eventMetadata.requiresPayment)) return null;
  const paymentServiceId = currentPayment.paymentServiceId ?? eventMetadata.serviceId;
  if (booking.status !== BookingStatus.PENDING || !paymentServiceId || !booking.eventType) {
    return fail(409, "Reserva paga em estado inválido");
  }

  const attemptHash = requestKeyHash(requestKey);
  if (currentPayment.expiresAt && Date.parse(currentPayment.expiresAt) <= Date.now()) {
    await prisma.booking.updateMany({
      where: { id: booking.id, status: BookingStatus.PENDING },
      data: { status: BookingStatus.REJECTED },
    });
    return fail(409, "A sessão de pagamento expirou. Reenvie a reserva.");
  }
  if (booking.idempotencyKey && booking.idempotencyKey !== attemptHash) {
    return fail(409, "Esta reserva pertence a outra tentativa");
  }
  if (!booking.idempotencyKey) {
    await prisma.booking.updateMany({
      where: { id: booking.id, status: BookingStatus.PENDING, idempotencyKey: null },
      data: {
        idempotencyKey: attemptHash,
        metadata: {
          ...currentPayment.map,
          requiresBookingPayment: true,
          nexusPaymentServiceId: paymentServiceId,
          nexusPaymentAttemptHash: attemptHash,
          nexusPaymentExpiresAt:
            currentPayment.expiresAt ?? new Date(booking.createdAt.getTime() + 30 * 60_000).toISOString(),
        },
      },
    });
    booking = await prisma.booking.findUnique({
      where: { uid: bookingUid },
      select: {
        id: true,
        uid: true,
        status: true,
        idempotencyKey: true,
        createdAt: true,
        startTime: true,
        endTime: true,
        metadata: true,
        eventType: { select: { id: true, metadata: true } },
      },
    });
    if (
      !booking ||
      !booking.eventType ||
      booking.idempotencyKey !== attemptHash ||
      booking.status !== BookingStatus.PENDING
    ) {
      return fail(409, "Esta reserva pertence a outra tentativa");
    }
  }

  const scope = await resolveNexusPaymentScope(booking.eventType.id);
  const rawBody = JSON.stringify({
    bookingUid: booking.uid,
    nexusServiceId: paymentServiceId,
    startAt: booking.startTime.toISOString(),
    endAt: booking.endTime.toISOString(),
  });
  const target = new URL("/api/nexus/agenda/motor/checkout/sessions", scope.origin);
  target.searchParams.set("tenant", scope.tenantId);
  target.searchParams.set("workspace", scope.workspaceKey);
  const signature = createHmac("sha256", scope.secret).update(rawBody, "utf8").digest("hex");
  const fetchSession = () =>
    fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cal-signature-256": signature },
      body: rawBody,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  let response: Response | null = null;
  for (let attempt = 0; attempt < 2 && !response; attempt++) {
    try {
      response = await fetchSession();
    } catch {
      response = null;
    }
  }
  if (!response) {
    return fail(503, "Não foi possível iniciar o pagamento. Reenvie os mesmos dados.");
  }
  const parsed = sessionSchema.safeParse(await response.json().catch(() => null));
  if (response.status >= 400 && response.status < 500) {
    await prisma.booking.updateMany({
      where: { id: booking.id, status: BookingStatus.PENDING, idempotencyKey: attemptHash },
      data: { status: BookingStatus.REJECTED },
    });
    return fail(response.status === 409 ? 409 : 503, "Não foi possível iniciar o pagamento.");
  }
  if (!response.ok || !parsed.success || Date.parse(parsed.data.expiresAt) <= Date.now()) {
    return fail(503, "Não foi possível iniciar o pagamento. Reenvie os mesmos dados.");
  }
  if (
    !validCheckoutUrl(parsed.data.checkoutUrl, parsed.data.checkoutSlug, parsed.data.reference, scope.origin)
  ) {
    return fail(503, "Checkout inválido");
  }

  const current = paymentMetadata(booking.metadata);
  const referenceHash = sha256(parsed.data.reference);
  if (current.referenceHash && current.referenceHash !== referenceHash) {
    return fail(409, "Sessão de pagamento divergente");
  }
  const updated = await prisma.booking.updateMany({
    where: { id: booking.id, status: BookingStatus.PENDING, idempotencyKey: attemptHash },
    data: {
      metadata: {
        ...current.map,
        requiresBookingPayment: true,
        nexusPaymentAttemptHash: attemptHash,
        nexusPaymentCheckoutReferenceHash: referenceHash,
        nexusPaymentExpiresAt: parsed.data.expiresAt,
      },
    },
  });
  if (updated.count !== 1) return fail(409, "Reserva paga em estado inválido");
  return { checkoutUrl: parsed.data.checkoutUrl, expiresAt: parsed.data.expiresAt };
}

async function validateCallbackBooking(
  scope: Scope,
  callback: Callback,
  client: Prisma.TransactionClient | typeof prisma
) {
  const booking = await client.booking.findUnique({
    where: { uid: callback.bookingUid },
    select: {
      id: true,
      uid: true,
      status: true,
      paid: true,
      userId: true,
      startTime: true,
      endTime: true,
      metadata: true,
      eventType: { select: { id: true, metadata: true, ...bookingConflictBuffersSelect } },
      user: {
        select: { id: true, uuid: true, email: true, username: true, role: true, destinationCalendar: true },
      },
    },
  });
  if (!booking?.eventType || !booking.user) return fail(404, "Reserva não localizada");
  const bookingMetadata = paymentMetadata(booking.metadata);
  if (!bookingMetadata.requiresPayment || !bookingMetadata.referenceHash || !bookingMetadata.expiresAt) {
    return fail(409, "Reserva não vinculada ao pagamento");
  }
  const bound = await resolveNexusPaymentScope(booking.eventType.id);
  if (bound.tenantId !== scope.tenantId || bound.workspaceKey !== scope.workspaceKey) {
    return fail(409, "Reserva fora do escopo");
  }
  if (sha256(callback.checkoutReference) !== bookingMetadata.referenceHash) {
    return fail(409, "Pagamento divergente");
  }
  if (bookingMetadata.confirmationState === "paid_unplaced" && bookingMetadata.unplacedReason) {
    return {
      kind: "terminal" as const,
      bookingUid: booking.uid,
      reason: bookingMetadata.unplacedReason,
    };
  }
  const paidAt = Date.parse(callback.paidAt);
  const expiresAt = Date.parse(bookingMetadata.expiresAt);
  if (!Number.isFinite(paidAt) || !Number.isFinite(expiresAt) || paidAt > expiresAt) {
    await client.booking.update({
      where: { id: booking.id },
      data: {
        ...(booking.status === BookingStatus.PENDING ? { status: BookingStatus.REJECTED } : {}),
        paid: true,
        metadata: {
          ...bookingMetadata.map,
          nexusPaymentPaidAt: callback.paidAt,
          nexusPaymentConfirmationState: "paid_unplaced",
          nexusPaymentUnplacedReason: "booking_expired",
        },
      },
    });
    return {
      kind: "terminal" as const,
      reason: "booking_expired",
      bookingUid: booking.uid,
    };
  }
  return { kind: "valid" as const, booking, bookingMetadata };
}

export async function beginNexusPaymentConfirmation(scope: Scope, callback: Callback) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${callback.bookingUid}, 0))::text`;
      const validated = await validateCallbackBooking(scope, callback, tx);
      if (validated.kind === "terminal") return validated;
      const { booking, bookingMetadata } = validated;
      if (booking.status === BookingStatus.ACCEPTED && booking.paid) {
        return { kind: "confirmed" as const, bookingUid: booking.uid };
      }
      if (booking.status !== BookingStatus.PENDING) return fail(409, "Reserva não está pendente");
      const overlapping = await tx.booking.findMany({
        where: {
          userId: booking.userId,
          uid: { not: booking.uid },
          status: { in: [BookingStatus.ACCEPTED, BookingStatus.PENDING] },
          ...bookingConflictSearchRange(booking),
        },
        select: {
          status: true,
          createdAt: true,
          metadata: true,
          startTime: true,
          endTime: true,
          eventType: { select: bookingConflictBuffersSelect },
        },
      });
      const nowMs = Date.now();
      const hasConflict = overlapping.some((other) => {
        if (!bookingIntervalsOverlap(booking, other)) return false;
        if (other.status === BookingStatus.ACCEPTED) return true;
        const metadata = paymentMetadata(other.metadata);
        if (!metadata.requiresPayment) return true;
        const expiresAt = metadata.expiresAt
          ? Date.parse(metadata.expiresAt)
          : other.createdAt.getTime() + 30 * 60_000;
        return expiresAt > nowMs;
      });
      if (hasConflict) {
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            status: BookingStatus.REJECTED,
            paid: true,
            metadata: {
              ...bookingMetadata.map,
              nexusPaymentPaidAt: callback.paidAt,
              nexusPaymentConfirmationState: "paid_unplaced",
              nexusPaymentUnplacedReason: "slot_unavailable",
            },
          },
        });
        return {
          kind: "terminal" as const,
          reason: "slot_unavailable",
          bookingUid: booking.uid,
        };
      }
      const startedAt = bookingMetadata.confirmationStartedAt
        ? Date.parse(bookingMetadata.confirmationStartedAt)
        : Number.NaN;
      if (
        bookingMetadata.confirmationState === "processing" &&
        Number.isFinite(startedAt) &&
        Date.now() - startedAt < 5 * 60_000
      ) {
        return { kind: "processing" as const, bookingUid: booking.uid };
      }
      const owner = booking.user;
      if (!owner) return fail(409, "Reserva sem profissional responsável");
      const now = new Date().toISOString();
      await tx.booking.update({
        where: { id: booking.id },
        data: {
          paid: true,
          metadata: {
            ...bookingMetadata.map,
            nexusPaymentPaidAt: callback.paidAt,
            nexusPaymentConfirmationState: "processing",
            nexusPaymentConfirmationStartedAt: now,
          },
        },
      });
      return {
        kind: "confirm" as const,
        bookingId: booking.id,
        bookingUid: booking.uid,
        user: owner,
      };
    },
    { timeout: 15_000 }
  );
}

export async function readNexusPaymentOwnerId(bookingUid: string): Promise<number> {
  const booking = await prisma.booking.findUnique({
    where: { uid: bookingUid },
    select: { userId: true },
  });
  if (!booking?.userId) return fail(404, "Reserva não localizada");
  return booking.userId;
}

export async function finishNexusPaymentConfirmation(bookingUid: string, state: "confirmed" | "failed") {
  const booking = await prisma.booking.findUnique({
    where: { uid: bookingUid },
    select: { id: true, metadata: true },
  });
  if (!booking) return;
  const metadata = paymentMetadata(booking.metadata);
  await prisma.booking.update({
    where: { id: booking.id },
    data: { metadata: { ...metadata.map, nexusPaymentConfirmationState: state } },
  });
}

export async function isNexusPaymentConfirmed(bookingUid: string): Promise<boolean> {
  const booking = await prisma.booking.findUnique({
    where: { uid: bookingUid },
    select: { status: true, paid: true },
  });
  return booking?.status === BookingStatus.ACCEPTED && booking.paid;
}
