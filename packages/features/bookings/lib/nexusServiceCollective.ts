import { createHmac } from "node:crypto";
import { HttpError } from "@calcom/lib/http-error";
import { prisma } from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";
import { MembershipRole, SchedulingType } from "@calcom/prisma/enums";
import { z } from "zod";

const marker = z.object({
  nexusCollectiveServiceId: z.string().uuid(),
  nexusCollectivePageId: z.string().uuid(),
});
const validationResponse = z.object({
  lengthMinutes: z.number().int().positive(),
  hosts: z.array(z.string()).min(2).max(50),
});
const webhookScope = z.object({ tenant: z.string().uuid(), workspace: z.string().min(1).max(100) });
const validationDomain = "agenda-service-collective-validation:v1:";

export type InternalServiceCollective = {
  eventTypeId: number;
  teamId: number;
  serviceId: string;
  pageId: string;
  hostIds: number[];
  lengthMinutes: number;
};

type CollectiveScope = { tenantId: string; workspaceKey: string };
export type PublicCollectiveBookingLink = CollectiveScope & {
  actorId: number;
  publicOwnerId: number;
  pageId: string;
  serviceId: string;
  requestId: string;
  durationMinutes: number;
};

export async function isRetiredPersonalBookingType(eventTypeId: number): Promise<boolean> {
  try {
    const [row] = await prisma.$queryRaw<{ retired: boolean }[]>`
      SELECT EXISTS (
        SELECT FROM "NexusPublicCollectiveBinding" WHERE "personalEventTypeId" = ${eventTypeId}
      ) AS retired
    `;
    return row?.retired ?? true;
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2010" &&
      error.meta?.code === "42P01"
    ) {
      // No binding can exist before its migration.
      return false;
    }
    return unavailable();
  }
}

export async function resolvePublicServiceCollective(
  scope: CollectiveScope,
  ownerId: number,
  binding: { pageId: string; serviceId: string; durationMinutes: number }
) {
  const [link] = await prisma.$queryRaw<{ collectiveEventTypeId: number; actorId: number }[]>`
    SELECT link."collectiveEventTypeId", actor."userId" AS "actorId"
    FROM "NexusPublicCollectiveBinding" link
    JOIN "EventType" personal ON personal.id = link."personalEventTypeId"
    JOIN "Account" actor ON actor.provider = 'nexus'
      AND actor."providerAccountId" = link."authorizedBy"::TEXT || ':' || link."workspaceKey"
    WHERE link."tenantId" = ${scope.tenantId}::uuid AND link."workspaceKey" = ${scope.workspaceKey}
      AND link."pageId" = ${binding.pageId}::uuid AND link."serviceId" = ${binding.serviceId}::uuid
      AND personal."userId" = ${ownerId} AND personal."teamId" IS NULL
  `.catch(() => unavailable());
  if (!link) throw new HttpError({ statusCode: 404, message: "event_type_not_found" });

  const [calendar] = await gridServiceCollectivesFor(link.actorId, link.collectiveEventTypeId).catch(() =>
    unavailable()
  );
  if (
    !calendar ||
    calendar.pageId !== binding.pageId ||
    calendar.serviceId !== binding.serviceId ||
    calendar.lengthMinutes !== binding.durationMinutes
  )
    return stale();
  await validateNexusServiceCollective(link.actorId, calendar, scope);
  return { ...calendar, actorId: link.actorId };
}

export async function gridServiceCollectivesFor(actorId: number, eventTypeId?: number) {
  const calendars = await prisma.eventType.findMany({
    where: {
      ...(eventTypeId === undefined ? {} : { id: eventTypeId }),
      schedulingType: SchedulingType.COLLECTIVE,
      hidden: true,
      seatsPerTimeSlot: null,
      assignAllTeamMembers: false,
      team: {
        members: {
          some: {
            userId: actorId,
            accepted: true,
            role: { in: [MembershipRole.OWNER, MembershipRole.ADMIN] },
          },
        },
      },
      hosts: { some: {}, none: { OR: [{ isFixed: false }, { groupId: { not: null } }] } },
    },
    select: {
      id: true,
      teamId: true,
      length: true,
      metadata: true,
      hosts: {
        select: {
          userId: true,
          member: { select: { accepted: true, userId: true, teamId: true } },
        },
      },
    },
  });
  return calendars.flatMap(({ id, teamId, length, metadata, hosts }) => {
    const parsed = marker.safeParse(metadata);
    if (
      !parsed.success ||
      !teamId ||
      hosts.length < 2 ||
      !hosts.every(
        ({ userId, member }) => member?.accepted && member.userId === userId && member.teamId === teamId
      )
    ) {
      return [];
    }
    return [
      {
        eventTypeId: id,
        teamId,
        serviceId: parsed.data.nexusCollectiveServiceId,
        pageId: parsed.data.nexusCollectivePageId,
        hostIds: hosts.map(({ userId }) => userId),
        lengthMinutes: length,
      },
    ];
  });
}

function unavailable(): never {
  throw new HttpError({ statusCode: 503, message: "agenda_new_booking_collective_unavailable" });
}

function stale(): never {
  throw new HttpError({ statusCode: 409, message: "agenda_new_booking_collective_stale" });
}

function configuredWebhook(): URL {
  try {
    const url = new URL(process.env.NEXUS_AGENDA_MOTOR_WEBHOOK_URL ?? "");
    const local = process.env.NODE_ENV !== "production" && url.hostname === "127.0.0.1";
    if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
      return unavailable();
    }
    return url;
  } catch {
    return unavailable();
  }
}

export async function validateNexusServiceCollective(
  actorId: number,
  calendar: InternalServiceCollective,
  expectedScope?: CollectiveScope
) {
  const configured = configuredWebhook();
  const webhook = await prisma.webhook.findFirst({
    where: {
      eventTypeId: calendar.eventTypeId,
      active: true,
      subscriberUrl: { startsWith: `${configured.origin}${configured.pathname}?` },
    },
    select: { subscriberUrl: true, secret: true },
    orderBy: { createdAt: "asc" },
  });
  if (!webhook?.secret) return unavailable();
  const stored = new URL(webhook.subscriberUrl);
  if (stored.origin !== configured.origin || stored.pathname !== configured.pathname) return unavailable();
  const scope = webhookScope.safeParse({
    tenant: stored.searchParams.get("tenant"),
    workspace: stored.searchParams.get("workspace"),
  });
  if (!scope.success) return unavailable();

  const { tenant, workspace } = scope.data;
  if (expectedScope && (tenant !== expectedScope.tenantId || workspace !== expectedScope.workspaceKey))
    return stale();
  const suffix = `:${workspace}`;
  const authorizedIds = Array.from(new Set([actorId, ...calendar.hostIds]));
  const accounts = await prisma.account.findMany({
    where: { provider: "nexus", userId: { in: authorizedIds }, providerAccountId: { endsWith: suffix } },
    select: { userId: true, providerAccountId: true },
  });
  const accountByUserId = new Map(accounts.map((account) => [account.userId, account.providerAccountId]));
  if (accounts.length !== authorizedIds.length || accountByUserId.size !== authorizedIds.length)
    return stale();
  const userId = accountByUserId.get(actorId)?.slice(0, -suffix.length);
  if (!userId || !z.string().uuid().safeParse(userId).success) return stale();

  const body = JSON.stringify({
    userId,
    pageId: calendar.pageId,
    serviceId: calendar.serviceId,
    expiresAt: Math.floor(Date.now() / 1000) + 15,
  });
  const signature = createHmac("sha256", webhook.secret).update(validationDomain).update(body).digest("hex");
  const target = new URL("/api/nexus/agenda/motor/coletivo/validar", configured.origin);
  target.searchParams.set("tenant", tenant);
  target.searchParams.set("workspace", workspace);
  const response = await fetch(target, {
    method: "POST",
    headers: { "content-type": "application/json", "x-cal-signature-256": signature },
    body,
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  }).catch(() => unavailable());
  if ([400, 403, 404, 409].includes(response.status)) return stale();
  if (!response.ok) return unavailable();

  const payload = validationResponse.safeParse(await response.json().catch(() => null));
  if (!payload.success) return unavailable();
  const hosts = new Set(payload.data.hosts);
  if (
    payload.data.lengthMinutes !== calendar.lengthMinutes ||
    hosts.size !== calendar.hostIds.length ||
    !calendar.hostIds.every((id) => hosts.has(accountByUserId.get(id) ?? ""))
  )
    return stale();
}

export async function revalidateServiceCollectiveForWrite(
  actorId: number | undefined,
  admitted: InternalServiceCollective,
  organizerId: number,
  durationMs: number
) {
  if (!actorId || !admitted.hostIds.includes(organizerId) || durationMs !== admitted.lengthMinutes * 60_000) {
    return stale();
  }

  const [current] = await gridServiceCollectivesFor(actorId, admitted.eventTypeId).catch(() => unavailable());
  if (
    !current ||
    current.teamId !== admitted.teamId ||
    current.serviceId !== admitted.serviceId ||
    current.pageId !== admitted.pageId ||
    current.lengthMinutes !== admitted.lengthMinutes ||
    current.hostIds.length !== admitted.hostIds.length ||
    !current.hostIds.every((id) => admitted.hostIds.includes(id))
  ) {
    return stale();
  }

  // Availability and organizer selection can involve slow calendar calls after admission.
  await validateNexusServiceCollective(actorId, current);
}
