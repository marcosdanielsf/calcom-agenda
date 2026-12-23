// Atualizado: 2026-12-06 05:59 BRT. Hold Pix é persistido antes da sessão S2S.
import process from "node:process";
import { getServerSession } from "@calcom/features/auth/lib/getServerSession";
import { getRegularBookingService } from "@calcom/features/bookings/di/RegularBookingService.container";
import { withClinicalMappedProfessionalLock } from "@calcom/features/bookings/lib/professionalBookingLock";
import { BotDetectionService } from "@calcom/features/bot-detection";
import { EventTypeRepository } from "@calcom/features/eventtypes/repositories/eventTypeRepository";
import { FeaturesRepository } from "@calcom/features/flags/features.repository";
import { checkRateLimitAndThrowError } from "@calcom/lib/checkRateLimitAndThrowError";
import getIP from "@calcom/lib/getIP";
import { HttpError } from "@calcom/lib/http-error";
import { submitNexusBooking, usesNexusBooking } from "@calcom/lib/nexus-booking/server";
import { checkCfTurnstileToken } from "@calcom/lib/server/checkCfTurnstileToken";
import { defaultResponder } from "@calcom/lib/server/defaultResponder";
import { piiHasher } from "@calcom/lib/server/PiiHasher";
import type { TraceContext } from "@calcom/lib/tracing";
import { prisma } from "@calcom/prisma";
import { CreationSource } from "@calcom/prisma/enums";
import { createNexusBookingPaymentSession } from "@lib/nexus-sso/bookingPayment";
import type { NextApiRequest } from "next";

async function handler(req: NextApiRequest & { userId?: number; traceContext: TraceContext }) {
  if (req.method !== "POST") throw new HttpError({ statusCode: 405, message: "Método não permitido" });
  const userIp = getIP(req);

  if (process.env.NEXT_PUBLIC_CLOUDFLARE_USE_TURNSTILE_IN_BOOKER === "1") {
    await checkCfTurnstileToken({
      token: req.body["cfToken"] as string,
      remoteIp: userIp,
    });
  }

  // Check for bot detection using feature flag
  const featuresRepository = new FeaturesRepository(prisma);
  const eventTypeRepository = new EventTypeRepository(prisma);
  const botDetectionService = new BotDetectionService(featuresRepository, eventTypeRepository);

  await botDetectionService.checkBotDetection({
    eventTypeId: req.body.eventTypeId,
    headers: req.headers,
  });

  await checkRateLimitAndThrowError({
    rateLimitingType: "core",
    identifier: `createBooking:${piiHasher.hash(userIp)}`,
  });

  if (usesNexusBooking()) return submitNexusBooking(req.body, req.headers["idempotency-key"]);
  const session = await getServerSession({ req });
  /* To mimic API behavior and comply with types */
  req.body = {
    ...req.body,
    creationSource: CreationSource.WEBAPP,
  };

  const regularBookingService = getRegularBookingService();
  // O booking já nasce com o hold server-side; a chamada de rede fica fora do advisory lock.
  const booking = await withClinicalMappedProfessionalLock(req.body.eventTypeId, () =>
    regularBookingService.createBooking({
      bookingData: req.body,
      bookingMeta: {
        userId: session?.user?.id || -1,
        hostname: req.headers.host || "",
        forcedSlug: req.headers["x-cal-force-slug"] as string | undefined,
        traceContext: req.traceContext,
        enforceGuestPhone: true,
      },
    })
  );
  if (typeof booking.uid !== "string") return booking;
  const nexusPayment = await createNexusBookingPaymentSession(booking.uid, req.headers["idempotency-key"]);
  return nexusPayment ? { ...booking, nexusPayment } : booking;
}

export default defaultResponder(handler, "/api/book/event");
