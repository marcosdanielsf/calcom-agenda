// Criado: 2026-12-06 05:59 BRT.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  booking: { findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn(), update: vi.fn() },
  webhook: { findFirst: vi.fn() },
  queryRaw: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@calcom/prisma", () => ({
  default: { booking: mocks.booking, webhook: mocks.webhook, $transaction: mocks.transaction },
}));

import { getRequiresConfirmationFlags } from "@calcom/features/bookings/lib/handleNewBooking/getRequiresConfirmationFlags";
import { BookingStatus } from "@calcom/prisma/enums";
import { beginNexusPaymentConfirmation, createNexusBookingPaymentSession } from "./bookingPayment";

const SERVICE = "33333333-3333-4333-8333-333333333333";
const TENANT = "11111111-1111-4111-8111-111111111111";
const SLUG = "S_a9".padEnd(43, "x");
const REFERENCE = "R_b8".padEnd(43, "y");
const ATTEMPT = "browser_attempt_00000001";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

const booking = (extra: Record<string, unknown> = {}) => ({
  id: 7,
  uid: "booking_uid_1234567890",
  status: BookingStatus.PENDING,
  paid: false,
  userId: 42,
  idempotencyKey: null,
  createdAt: new Date("2030-01-10T09:00:00.000Z"),
  startTime: new Date("2030-01-10T10:00:00.000Z"),
  endTime: new Date("2030-01-10T10:30:00.000Z"),
  metadata: {
    requiresBookingPayment: true,
    nexusPaymentServiceId: SERVICE,
    nexusPaymentHoldCreatedAt: "2030-01-10T09:00:00.000Z",
  },
  eventType: { id: 9, metadata: { nexusServiceId: SERVICE, requiresBookingPayment: true } },
  user: {
    id: 42,
    uuid: "user-uuid",
    email: "owner@example.test",
    username: "owner",
    role: "USER",
    destinationCalendar: null,
  },
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("NEXUS_AGENDA_MOTOR_WEBHOOK_URL", "https://nexus.example.test/api/agenda/motor/webhook");
  mocks.webhook.findFirst.mockResolvedValue({
    subscriberUrl: `https://nexus.example.test/api/agenda/motor/webhook?tenant=${TENANT}&workspace=loc_a`,
    secret: "derived-secret",
  });
  mocks.booking.updateMany.mockResolvedValue({ count: 1 });
  mocks.booking.update.mockResolvedValue({});
  mocks.booking.findMany.mockResolvedValue([]);
  mocks.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({ booking: mocks.booking, webhook: mocks.webhook, $queryRaw: mocks.queryRaw })
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("hold pago nativo", () => {
  it("força PENDING inclusive no reagendamento pelo dono", async () => {
    const result = await getRequiresConfirmationFlags({
      eventType: {
        metadata: { requiresBookingPayment: true },
        requiresConfirmation: false,
        requiresConfirmationForFreeEmail: false,
      },
      bookingStartTime: "2030-01-10T10:00:00.000Z",
      userId: 42,
      originalRescheduledBookingOrganizerId: 42,
      paymentAppData: { price: 0 },
      bookerEmail: "booker@example.test",
    });
    expect(result).toEqual({ userReschedulingIsOwner: true, isConfirmedByDefault: false });
  });

  it("recupera sessão por bookingUid e aceita somente checkout absoluto do Nexus", async () => {
    mocks.booking.findUnique
      .mockResolvedValueOnce(
        booking({
          eventType: { id: 9, metadata: { nexusServiceId: SERVICE, requiresBookingPayment: false } },
        })
      )
      .mockResolvedValueOnce(
        booking({
          idempotencyKey: hash(ATTEMPT),
          eventType: { id: 9, metadata: { nexusServiceId: SERVICE, requiresBookingPayment: false } },
        })
      );
    const fetcher = vi.fn().mockResolvedValue(
      Response.json({
        status: "awaiting_payment",
        checkoutSlug: SLUG,
        reference: REFERENCE,
        amountCents: 15000,
        expiresAt: "2030-01-10T09:30:00.000Z",
        checkoutUrl: `https://nexus.example.test/checkout/${SLUG}#reserva=${REFERENCE}`,
      })
    );
    vi.stubGlobal("fetch", fetcher);

    await expect(createNexusBookingPaymentSession("booking_uid_1234567890", ATTEMPT)).resolves.toEqual({
      checkoutUrl: `https://nexus.example.test/checkout/${SLUG}#reserva=${REFERENCE}`,
      expiresAt: "2030-01-10T09:30:00.000Z",
    });
    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toContain(`/checkout/sessions?tenant=${TENANT}&workspace=loc_a`);
    expect(init.headers["x-cal-signature-256"]).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.parse(init.body)).toMatchObject({
      bookingUid: "booking_uid_1234567890",
      nexusServiceId: SERVICE,
    });
  });

  it("não entrega checkout para outra tentativa do browser", async () => {
    mocks.booking.findUnique.mockResolvedValue(booking({ idempotencyKey: "other-attempt" }));
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    await expect(createNexusBookingPaymentSession("booking_uid_1234567890", ATTEMPT)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejeita e libera callback pago depois da expiração", async () => {
    mocks.booking.findUnique.mockResolvedValue(
      booking({
        metadata: {
          requiresBookingPayment: true,
          nexusPaymentCheckoutReferenceHash: hash(REFERENCE),
          nexusPaymentExpiresAt: "2030-01-10T09:30:00.000Z",
        },
      })
    );
    await expect(
      beginNexusPaymentConfirmation(
        { tenantId: TENANT, workspaceKey: "loc_a" },
        {
          bookingUid: "booking_uid_1234567890",
          checkoutReference: REFERENCE,
          paidAt: "2030-01-10T09:30:01.000Z",
        }
      )
    ).resolves.toEqual({
      kind: "terminal",
      reason: "booking_expired",
      bookingUid: "booking_uid_1234567890",
    });
    expect(mocks.booking.update).toHaveBeenCalledWith({
      where: { id: 7 },
      data: expect.objectContaining({
        status: BookingStatus.REJECTED,
        paid: true,
        metadata: expect.objectContaining({
          nexusPaymentConfirmationState: "paid_unplaced",
          nexusPaymentUnplacedReason: "booking_expired",
        }),
      }),
    });
  });
});
