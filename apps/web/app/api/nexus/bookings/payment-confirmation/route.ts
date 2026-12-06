// Criado: 2026-12-06 05:59 BRT. Callback assinado que libera uma reserva paga exatamente uma vez.
import { createHmac, timingSafeEqual } from "node:crypto";
import { withProfessionalBookingLock } from "@calcom/features/bookings/lib/professionalBookingLock";
import logger from "@calcom/lib/logger";
import { distributedTracing } from "@calcom/lib/tracing/factory";
import { confirmHandler } from "@calcom/trpc/server/routers/viewer/bookings/confirm.handler";
import {
  beginNexusPaymentConfirmation,
  finishNexusPaymentConfirmation,
  isNexusPaymentConfirmed,
  nexusPaymentCallbackSchema,
  readNexusPaymentOwnerId,
} from "@lib/nexus-sso/bookingPayment";
import { webhookFor } from "@lib/nexus-sso/teamEventTypes";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const log = logger.getSubLogger({ prefix: ["nexus-payment-confirmation"] });
const MAX_BODY_BYTES = 4 * 1024;
const scopeSchema = z.object({ tenantId: z.string().uuid(), workspaceKey: z.string().min(1).max(100) });
const reply = (body: Record<string, unknown>, status: number) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

function validSignature(rawBody: string, received: string | null, secret: string): boolean {
  if (!received || !/^[a-f0-9]{64}$/.test(received)) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return timingSafeEqual(Buffer.from(received, "hex"), Buffer.from(expected, "hex"));
}

export async function POST(req: NextRequest) {
  const scope = scopeSchema.safeParse({
    tenantId: req.nextUrl.searchParams.get("tenant"),
    workspaceKey: req.nextUrl.searchParams.get("workspace"),
  });
  if (!scope.success) return reply({ error: "bad_scope" }, 400);

  const rawBody = await req.text();
  if (Buffer.byteLength(rawBody, "utf8") > MAX_BODY_BYTES) return reply({ error: "payload_too_large" }, 413);
  let secret: string;
  try {
    secret = webhookFor(scope.data).secret;
  } catch {
    return reply({ error: "agenda_unavailable" }, 503);
  }
  if (!validSignature(rawBody, req.headers.get("x-nexus-signature-256"), secret)) {
    return reply({ error: "invalid_signature" }, 401);
  }

  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return reply({ error: "bad_request" }, 400);
  }
  const payload = nexusPaymentCallbackSchema.safeParse(json);
  if (!payload.success) return reply({ error: "bad_request" }, 400);

  try {
    const ownerId = await readNexusPaymentOwnerId(payload.data.bookingUid);
    return await withProfessionalBookingLock(ownerId, async () => {
      const claim = await beginNexusPaymentConfirmation(scope.data, payload.data);
      if (claim.kind === "confirmed") {
        return reply({ success: true, status: "already_confirmed", bookingUid: claim.bookingUid }, 200);
      }
      if (claim.kind === "processing") {
        return reply({ success: true, status: "processing", bookingUid: claim.bookingUid }, 202);
      }
      if (claim.kind === "terminal") {
        return reply(
          {
            success: true,
            status: "paid_unplaced",
            reason: claim.reason,
            bookingUid: claim.bookingUid,
          },
          200
        );
      }

      try {
        await confirmHandler({
          ctx: {
            user: claim.user,
            traceContext: distributedTracing.createTrace("nexus_payment_confirmation", {
              meta: { bookingUid: claim.bookingUid },
            }),
          },
          input: { bookingId: claim.bookingId, confirmed: true, emailsEnabled: true },
        });
        await finishNexusPaymentConfirmation(claim.bookingUid, "confirmed");
        return reply({ success: true, status: "confirmed", bookingUid: claim.bookingUid }, 200);
      } catch (error) {
        if (await isNexusPaymentConfirmed(claim.bookingUid)) {
          await finishNexusPaymentConfirmation(claim.bookingUid, "confirmed");
          return reply({ success: true, status: "already_confirmed", bookingUid: claim.bookingUid }, 200);
        }
        await finishNexusPaymentConfirmation(claim.bookingUid, "failed");
        throw error;
      }
    });
  } catch (error) {
    const statusCode = (error as { statusCode?: unknown })?.statusCode;
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
      return reply({ error: "payment_confirmation_rejected" }, statusCode);
    }
    log.error("falha ao confirmar reserva paga", {
      message: error instanceof Error ? error.message : "desconhecido",
    });
    return reply({ error: "payment_confirmation_failed" }, 503);
  }
}
