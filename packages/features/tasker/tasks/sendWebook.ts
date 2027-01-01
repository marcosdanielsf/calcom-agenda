import { WebhookVersion } from "@calcom/features/webhooks/lib/interface/IWebhookRepository";
import sendPayload, { sendGenericWebhookPayload } from "@calcom/features/webhooks/lib/sendPayload";
import prisma from "@calcom/prisma";
import { z } from "zod";

const sendWebhookPayloadSchema = z.object({
  secretKey: z.string().nullable(),
  triggerEvent: z.string(),
  createdAt: z.string(),
  webhookId: z.string().optional(),
  webhook: z.object({
    subscriberUrl: z.string().url(),
    appId: z.string().nullable(),
    payloadTemplate: z.string().nullable(),
    version: z.nativeEnum(WebhookVersion),
  }),
  // TODO: Define the data schema
  data: z.any(),
});

export async function sendWebhook(payload: string): Promise<void> {
  try {
    const { secretKey, triggerEvent, createdAt, webhook, data, webhookId } = sendWebhookPayloadSchema.parse(
      JSON.parse(payload)
    );
    if (webhookId) {
      if (triggerEvent !== "BOOKING_CREATED" && triggerEvent !== "BOOKING_REJECTED")
        throw new Error("Unsupported agenda decision webhook event");
      const current = await prisma.webhook.findFirst({
        where: {
          id: webhookId,
          active: true,
          subscriberUrl: webhook.subscriberUrl,
          appId: null,
          teamId: null,
          payloadTemplate: null,
          platform: false,
          platformOAuthClientId: null,
          eventTriggers: { has: triggerEvent },
        },
        select: { secret: true },
      });
      if (!current?.secret) throw new Error("Agenda decision webhook subscription unavailable");
      const result = await sendGenericWebhookPayload({
        secretKey: current.secret,
        triggerEvent,
        createdAt,
        webhook,
        data,
        rootData: { nexusOperatorDecision: triggerEvent === "BOOKING_CREATED" ? "confirm" : "reject" },
      });
      if (!result.ok) throw new Error(`Agenda decision webhook returned HTTP ${result.status}`);
      return;
    }
    await sendPayload(secretKey, triggerEvent, createdAt, webhook, data);
  } catch (error) {
    console.error(error);
    throw error;
  }
}
