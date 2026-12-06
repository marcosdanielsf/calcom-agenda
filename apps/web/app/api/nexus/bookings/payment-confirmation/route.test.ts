// Criado: 2026-12-06 05:59 BRT.
import { createHmac } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  begin: vi.fn(),
  finish: vi.fn(),
  confirmed: vi.fn(),
  owner: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock("@calcom/lib/logger", () => ({ default: { getSubLogger: () => ({ error: vi.fn() }) } }));
vi.mock("@calcom/lib/tracing/factory", () => ({
  distributedTracing: { createTrace: () => ({ traceId: "t", spanId: "s", operation: "test" }) },
}));
vi.mock("@calcom/features/bookings/lib/professionalBookingLock", () => ({
  withProfessionalBookingLock: (_id: number, action: () => unknown) => action(),
}));
vi.mock("@calcom/trpc/server/routers/viewer/bookings/confirm.handler", () => ({
  confirmHandler: mocks.confirm,
}));
vi.mock("@lib/nexus-sso/teamEventTypes", () => ({
  webhookFor: () => ({ subscriberUrl: "https://nexus.example.test", secret: "derived-secret" }),
}));
vi.mock("@lib/nexus-sso/bookingPayment", async () => {
  const { z } = await import("zod");
  return {
    nexusPaymentCallbackSchema: z
      .object({
        bookingUid: z.string().min(10),
        checkoutReference: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
        paidAt: z.string().datetime({ offset: true }),
      })
      .strict(),
    beginNexusPaymentConfirmation: mocks.begin,
    finishNexusPaymentConfirmation: mocks.finish,
    isNexusPaymentConfirmed: mocks.confirmed,
    readNexusPaymentOwnerId: mocks.owner,
  };
});

import { POST } from "./route";

const TENANT = "11111111-1111-4111-8111-111111111111";
const payload = {
  bookingUid: "booking_uid_1234567890",
  checkoutReference: "R_b8".padEnd(43, "y"),
  paidAt: "2030-01-10T09:20:00.000Z",
};

function request(body: string, valid = true) {
  const signature = createHmac("sha256", "derived-secret").update(body).digest("hex");
  return new NextRequest(
    `https://agenda.socialfy.me/api/nexus/bookings/payment-confirmation?tenant=${TENANT}&workspace=loc_a`,
    { method: "POST", headers: { "x-nexus-signature-256": valid ? signature : "0".repeat(64) }, body }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.owner.mockResolvedValue(42);
  mocks.finish.mockResolvedValue(undefined);
  mocks.confirm.mockResolvedValue({ status: "ACCEPTED" });
  mocks.confirmed.mockResolvedValue(false);
});

describe("POST payment-confirmation", () => {
  it("recusa assinatura inválida e JSON malformado", async () => {
    expect((await POST(request(JSON.stringify(payload), false))).status).toBe(401);
    expect((await POST(request("{"))).status).toBe(400);
    expect(mocks.begin).not.toHaveBeenCalled();
  });

  it("confirma uma vez e responde replay como already_confirmed", async () => {
    mocks.begin.mockResolvedValueOnce({
      kind: "confirm",
      bookingId: 7,
      bookingUid: payload.bookingUid,
      user: {
        id: 42,
        uuid: "u",
        email: "owner@example.test",
        username: "owner",
        role: "USER",
        destinationCalendar: null,
      },
    });
    const first = await POST(request(JSON.stringify(payload)));
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ success: true, status: "confirmed" });
    expect(mocks.confirm).toHaveBeenCalledTimes(1);

    mocks.begin.mockResolvedValueOnce({ kind: "confirmed", bookingUid: payload.bookingUid });
    const replay = await POST(request(JSON.stringify(payload)));
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ success: true, status: "already_confirmed" });
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
  });

  it("encerra pagamento expirado sem confirmar o horário", async () => {
    mocks.begin.mockResolvedValue({
      kind: "terminal",
      reason: "booking_expired",
      bookingUid: payload.bookingUid,
    });
    const response = await POST(request(JSON.stringify(payload)));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      success: true,
      status: "paid_unplaced",
      reason: "booking_expired",
    });
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
});
