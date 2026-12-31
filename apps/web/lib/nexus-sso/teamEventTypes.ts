// Criado: 2026-11-02 BRT. Calendario de equipe que o Nexus administra: rodizio (o motor escolhe
// um atendente livre) e coletivo (todos os atendentes juntos). A escolha do atendente ja existe
// no motor; esta versao MIT so nao tinha como criar a equipe, entao a equipe e criada por aqui.
// Uma equipe por subconta. O slug e um hash, nada do Nexus fica legivel na pagina publica.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import { isNexusServiceCollective } from "@calcom/features/eventtypes/lib/isNexusServiceCollective";
import slugify from "@calcom/lib/slugify";
import prisma from "@calcom/prisma";
import { MembershipRole, SchedulingType, WebhookTriggerEvents } from "@calcom/prisma/enums";
import { z } from "zod";
import { resolveNexusUser } from "./provision";

const host = z
  .object({
    sub: z.string().min(1).max(100),
    email: z.string().email().max(320),
    name: z.string().max(200).nullable(),
    priority: z.number().int().min(0).max(4),
    weight: z.number().int().min(1).max(1000).optional(),
  })
  .strict();

const calendar = z
  .object({
    eventTypeId: z.number().int().positive().nullable(),
    requestKey: z.string().uuid(),
    serviceCollective: z.literal(true).optional(),
    servicePageId: z.string().uuid().optional(),
    publicLink: z
      .object({
        personalEventTypeId: z.number().int().positive(),
        authorizedBy: z.string().uuid(),
      })
      .strict()
      .optional(),
    title: z.string().trim().min(1).max(200),
    lengthMinutes: z.number().int().min(1).max(1440),
    description: z.string().max(2000).nullable(),
    kind: z.enum(["round_robin", "collective"]),
    distribution: z.enum(["availability", "equal"]),
    hidden: z.boolean(),
    hosts: z
      .array(host)
      .min(1)
      .max(50)
      // A mesma pessoa duas vezes estoura a chave unica (userId, eventTypeId) no create e vira um 500 enganoso.
      .refine(
        (list) =>
          new Set(list.map((h) => h.sub)).size === list.length &&
          new Set(list.map((h) => h.email.toLowerCase())).size === list.length,
        { message: "hosts repetidos" }
      ),
  })
  .strict()
  .refine((input) =>
    input.serviceCollective
      ? !!input.servicePageId &&
        input.eventTypeId === null &&
        input.kind === "collective" &&
        input.hidden &&
        input.hosts.length > 1
      : !input.servicePageId && !input.publicLink
  );

const scope = { tenantId: z.string().uuid(), workspaceKey: z.string().min(1).max(100) };

const calendarId = z.string().regex(/^[a-f0-9]{64}$/);
export const calendarPreferencesSchema = z
  .object({
    ...scope,
    op: z.literal("calendar_preferences"),
    change: z
      .discriminatedUnion("kind", [
        z.object({ kind: z.literal("destination"), calendarId }).strict(),
        z.object({ kind: z.literal("conflict"), calendarId, enabled: z.boolean() }).strict(),
        z.object({ kind: z.literal("privacy"), enabled: z.boolean() }).strict(),
      ])
      .optional(),
  })
  .strict();

export async function calendarPreferences(
  user: { id: number; email: string },
  input: z.infer<typeof calendarPreferencesSchema>
) {
  const { getUsersCredentialsIncludeServiceAccountKey } = await import(
    "@calcom/app-store/delegationCredential"
  );
  const { getCalendarCredentials, getConnectedCalendars } = await import(
    "@calcom/features/calendars/lib/CalendarManager"
  );
  const userId = user.id;
  const activeUser = await prisma.user.findFirst({
    where: { id: userId, locked: false },
    select: { id: true },
  });
  if (!activeUser) return null;
  const credentials = await getUsersCredentialsIncludeServiceAccountKey(user);
  const candidates = getCalendarCredentials(credentials.filter((c) => c.userId === userId && !c.invalid));
  const { connectedCalendars } = await getConnectedCalendars(candidates, []);
  // Rebuild the allowlist on every write. External identifiers and credentials stay on the server.
  const available = connectedCalendars.flatMap((connection) =>
    (connection.calendars ?? [])
      .filter(
        (cal) =>
          cal.integration === connection.integration.type && cal.credentialId === connection.credentialId
      )
      .map((cal) => {
        const binding = {
          integration: cal.integration,
          externalId: cal.externalId,
          credentialId: cal.credentialId,
          delegationCredentialId: cal.delegationCredentialId ?? null,
        };
        const id = createHash("sha256")
          .update(JSON.stringify([input.tenantId, input.workspaceKey, userId, binding]))
          .digest("hex");
        return {
          id,
          binding,
          name: cal.name || cal.email || null,
          writable: cal.readOnly === false,
          primaryEmail: connection.calendars?.find((entry) => entry.primary)?.email ?? null,
        };
      })
  );
  const change = input.change;
  if (change?.kind === "privacy") {
    await prisma.$executeRaw`UPDATE "users" SET metadata =
      jsonb_set(CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END,
        '{nexusPrivateCalendar}', to_jsonb(${change.enabled}::boolean))
      WHERE id = ${userId}`;
  } else if (change) {
    const picked = available.find((item) => item.id === change.calendarId);
    if (!picked || (change.kind === "destination" && !picked.writable)) return null;
    const saved = await prisma.$transaction(async (tx) => {
      // A nullable eventTypeId does not prevent duplicate user-level selections.
      await tx.$queryRaw`SELECT id FROM "users" WHERE id = ${userId} FOR UPDATE`;
      const { credentialId, integration, externalId } = picked.binding;
      const owned = await tx.credential.findFirst({
        where: { id: credentialId, userId, type: integration, OR: [{ invalid: false }, { invalid: null }] },
        select: { id: true },
      });
      if (!owned) return false;
      if (change.kind === "destination") {
        const data = { ...picked.binding, primaryEmail: picked.primaryEmail };
        await tx.destinationCalendar.upsert({
          where: { userId },
          create: { userId, ...data },
          update: data,
          select: { id: true },
        });
      } else {
        const where = { userId, eventTypeId: null, ...picked.binding };
        if (!change.enabled) {
          await tx.selectedCalendar.deleteMany({ where });
        } else {
          const current = await tx.selectedCalendar.findFirst({
            where: { userId, eventTypeId: null, integration, externalId },
            select: { credentialId: true, delegationCredentialId: true },
          });
          if (
            current &&
            (current.credentialId !== credentialId ||
              current.delegationCredentialId !== picked.binding.delegationCredentialId)
          )
            return false;
          if (!current) await tx.selectedCalendar.create({ data: where, select: { id: true } });
        }
      }
      return true;
    });
    if (!saved) return null;
  }
  const select = {
    integration: true,
    externalId: true,
    credentialId: true,
    delegationCredentialId: true,
  } as const;
  const state = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      metadata: true,
      destinationCalendar: { select },
      selectedCalendars: { where: { eventTypeId: null }, select },
    },
  });
  if (!state) return null;
  const metadata = state.metadata;
  return {
    privateMode:
      !!metadata &&
      typeof metadata === "object" &&
      !Array.isArray(metadata) &&
      metadata.nexusPrivateCalendar === true,
    incomplete:
      credentials.some((c) => c.type.endsWith("_calendar") && c.invalid) ||
      connectedCalendars.some((connection) => !connection.calendars || connection.error),
    calendars: available.map(({ id, binding, name, writable }) => {
      const matches = (row: (typeof state.selectedCalendars)[number]) =>
        row.integration === binding.integration &&
        row.externalId === binding.externalId &&
        row.credentialId === binding.credentialId &&
        row.delegationCredentialId === binding.delegationCredentialId;
      return {
        id,
        name,
        writable,
        destination: !!state.destinationCalendar && matches(state.destinationCalendar),
        conflict: state.selectedCalendars.some(matches),
      };
    }),
  };
}

export const nexusTeamEventTypeInputSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list"), ...scope }).strict(),
  z
    .object({ op: z.literal("upsert"), ...scope, teamName: z.string().trim().min(1).max(200), calendar })
    .strict(),
  z.object({ op: z.literal("remove"), ...scope, eventTypeId: z.number().int().positive() }).strict(),
]);

export type NexusTeamEventTypeInput = z.infer<typeof nexusTeamEventTypeInputSchema>;
type CalendarInput = z.infer<typeof calendar>;
type Scope = { tenantId: string; workspaceKey: string };

export type NexusTeamCalendar = {
  eventTypeId: number;
  title: string;
  slug: string;
  teamSlug: string;
  teamName: string;
  lengthMinutes: number;
  description: string | null;
  kind: "round_robin" | "collective";
  distribution: "availability" | "equal";
  hidden: boolean;
  serviceCollectiveDraft: boolean;
  publicCollective?: true;
  hosts: { sub: string | null; email: string; name: string | null; priority: number; weight: number }[];
};

export class NexusTeamWebhookUnconfiguredError extends Error {}

export const WEBHOOK_TRIGGERS = [
  WebhookTriggerEvents.BOOKING_CREATED,
  WebhookTriggerEvents.BOOKING_REQUESTED,
  WebhookTriggerEvents.BOOKING_REJECTED,
  WebhookTriggerEvents.BOOKING_RESCHEDULED,
  WebhookTriggerEvents.BOOKING_CANCELLED,
  WebhookTriggerEvents.BOOKING_NO_SHOW_UPDATED,
  WebhookTriggerEvents.BOOKING_PAYMENT_INITIATED,
];

const attendance = WebhookTriggerEvents.BOOKING_NO_SHOW_UPDATED;
const plainSubscription = {
  active: true,
  teamId: null,
  appId: null,
  platform: false,
  platformOAuthClientId: null,
  payloadTemplate: null,
};

/** Existing team calendars only use the event-type subscription, never a host's personal one. */
export async function prepareAttendanceWebhook(scope: Scope, ownerId: number, eventTypeId?: number) {
  const team = { slug: teamSlugFor(scope), parentId: null };
  const ownership = { OR: [{ userId: ownerId, teamId: null }, { team }] };
  const type = eventTypeId
    ? await prisma.eventType.findFirst({
        where: { id: eventTypeId, ...ownership },
        select: { teamId: true },
      })
    : null;
  if (eventTypeId && !type) return false;
  const where = {
    ...webhookFor(scope),
    ...plainSubscription,
    OR: [
      ...(type?.teamId ? [] : [{ userId: ownerId, eventTypeId: null }]),
      { eventTypeId: eventTypeId ?? { not: null }, eventType: ownership },
    ],
    eventTriggers: {
      hasEvery: [WebhookTriggerEvents.BOOKING_CREATED, WebhookTriggerEvents.BOOKING_CANCELLED],
    },
  };
  await prisma.webhook.updateMany({
    where: { ...where, NOT: { eventTriggers: { has: attendance } } },
    data: { eventTriggers: { push: attendance } },
  });
  if (!eventTypeId) return true;
  return Boolean(
    await prisma.webhook.findFirst({
      where: { ...where, AND: { eventTriggers: { has: attendance } } },
      select: { id: true },
    })
  );
}

/** Upgrade only a live subscription owned by this account, never a manually disabled or unrelated one. */
export async function preparePendingWebhook(scope: Scope, ownerId: number, eventTypeId: number) {
  const where = {
    ...webhookFor(scope),
    ...plainSubscription,
    OR: [
      { userId: ownerId, eventTypeId: null },
      { eventTypeId, eventType: { userId: ownerId, teamId: null } },
    ],
    eventTriggers: {
      hasEvery: [
        WebhookTriggerEvents.BOOKING_REQUESTED,
        WebhookTriggerEvents.BOOKING_CREATED,
        WebhookTriggerEvents.BOOKING_CANCELLED,
      ],
    },
  };
  const rejected = WebhookTriggerEvents.BOOKING_REJECTED;
  for (const trigger of [rejected, attendance]) {
    await prisma.webhook.updateMany({
      where: { ...where, NOT: { eventTriggers: { has: trigger } } },
      data: { eventTriggers: { push: trigger } },
    });
  }
  return Boolean(
    await prisma.webhook.findFirst({
      where: { ...where, AND: { eventTriggers: { hasEvery: [rejected, attendance] } } },
      select: { id: true },
    })
  );
}

export function teamSlugFor({ tenantId, workspaceKey }: Scope): string {
  return `equipe-${createHash("sha256").update(`${tenantId}:${workspaceKey}`).digest("hex").slice(0, 16)}`;
}

/** Reserva de equipe so avisa webhook ligado ao tipo. O endereco diz ao Nexus de qual conta ela e. */
export function webhookFor(s: Scope): { subscriberUrl: string; secret: string } {
  const url = process.env.NEXUS_AGENDA_MOTOR_WEBHOOK_URL?.trim();
  const secret = process.env.NEXUS_AGENDA_TEAM_WEBHOOK_SECRET?.trim();
  if (!url || !secret) throw new NexusTeamWebhookUnconfiguredError();
  const target = new URL(url);
  target.searchParams.set("tenant", s.tenantId);
  target.searchParams.set("workspace", s.workspaceKey);
  // Segredo proprio da subconta: quem le a linha do webhook nao assina evento de outra conta.
  const derived = createHmac("sha256", secret)
    .update(`agenda-webhook:${s.tenantId}:${s.workspaceKey}`)
    .digest("hex");
  return { subscriberUrl: target.toString(), secret: derived };
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "P2002";
}

async function findTeam(s: Scope) {
  return prisma.team.findFirst({
    where: { slug: teamSlugFor(s), parentId: null },
    select: { id: true, slug: true, name: true },
  });
}

async function ensureTeam(s: Scope, name: string, ownerUserId: number, keepTeamName = false) {
  const found = await findTeam(s);
  if (found) {
    // Equipe do Nexus e sempre privada: a pagina publica nao lista atendentes nem seus tipos individuais.
    await prisma.team.update({
      where: { id: found.id },
      data: { ...(!keepTeamName && found.name !== name ? { name } : {}), isPrivate: true },
    });
    await prisma.membership.upsert({
      where: { userId_teamId: { userId: ownerUserId, teamId: found.id } },
      create: { userId: ownerUserId, teamId: found.id, role: MembershipRole.ADMIN, accepted: true },
      update: { accepted: true },
    });
    return found;
  }
  try {
    return await prisma.team.create({
      data: {
        name,
        slug: teamSlugFor(s),
        hideBranding: true,
        hideTeamProfileLink: true,
        isPrivate: true,
        members: { create: { userId: ownerUserId, role: MembershipRole.OWNER, accepted: true } },
      },
      select: { id: true, slug: true, name: true },
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    const raced = await findTeam(s);
    if (raced) return raced;
    throw e;
  }
}

async function listCalendars(s: Scope): Promise<NexusTeamCalendar[]> {
  const team = await findTeam(s);
  if (!team?.slug) return [];
  const teamSlug = team.slug;
  const rows = await prisma.eventType.findMany({
    where: { teamId: team.id },
    orderBy: { id: "asc" },
    select: {
      id: true,
      title: true,
      slug: true,
      length: true,
      description: true,
      hidden: true,
      metadata: true,
      schedulingType: true,
      isRRWeightsEnabled: true,
      hosts: {
        select: {
          priority: true,
          weight: true,
          user: {
            select: {
              email: true,
              name: true,
              accounts: { where: { provider: "nexus" }, select: { providerAccountId: true } },
            },
          },
        },
      },
    },
  });
  return rows.map((row) => ({
    eventTypeId: row.id,
    title: row.title,
    slug: row.slug,
    teamSlug,
    teamName: team.name,
    lengthMinutes: row.length,
    description: row.description,
    kind: row.schedulingType === SchedulingType.COLLECTIVE ? "collective" : "round_robin",
    distribution: row.isRRWeightsEnabled ? "equal" : "availability",
    hidden: row.hidden,
    serviceCollectiveDraft: isNexusServiceCollective(row.metadata),
    hosts: row.hosts.map((h) => ({
      sub: h.user.accounts[0]?.providerAccountId ?? null,
      email: h.user.email,
      name: h.user.name,
      priority: h.priority ?? 2,
      weight: h.weight ?? 100,
    })),
  }));
}

async function resolveHosts(teamId: number, input: CalendarInput) {
  const rows = [];
  for (const person of input.hosts) {
    const user = await resolveNexusUser({ sub: person.sub, email: person.email, name: person.name });
    const member = await prisma.membership.upsert({
      where: { userId_teamId: { userId: user.id, teamId } },
      create: { userId: user.id, teamId, role: MembershipRole.MEMBER, accepted: true },
      update: { accepted: true },
      select: { id: true },
    });
    rows.push({
      userId: user.id,
      memberId: member.id,
      isFixed: input.kind === "collective",
      priority: person.priority,
      weight: person.weight ?? 100,
    });
  }
  return rows;
}

/** Quem nao atende mais nenhum calendario da equipe perde o acesso a ela. */
async function pruneMembers(teamId: number) {
  // Pelo userId: host criado pela tela do motor nao tem memberId.
  const hosts = await prisma.host.findMany({
    where: { eventType: { teamId } },
    select: { userId: true },
    distinct: ["userId"],
  });
  await prisma.membership.deleteMany({
    where: { teamId, role: MembershipRole.MEMBER, userId: { notIn: hosts.map((h) => h.userId) } },
  });
}

async function updateCalendar(
  eventTypeId: number,
  hosts: Awaited<ReturnType<typeof resolveHosts>>,
  data: object
) {
  // Quem continua atendendo fica com a linha: o rodizio usa a data de entrada para dividir igual.
  const keep = hosts.map((h) => h.userId);
  await prisma.$transaction([
    prisma.host.deleteMany({ where: { eventTypeId, userId: { notIn: keep } } }),
    ...hosts.map(({ userId, ...rest }) =>
      prisma.host.upsert({
        where: { userId_eventTypeId: { userId, eventTypeId } },
        create: { ...rest, userId, eventTypeId },
        update: {
          isFixed: rest.isFixed,
          priority: rest.priority,
          weight: rest.weight,
          memberId: rest.memberId,
        },
      })
    ),
    prisma.eventType.update({ where: { id: eventTypeId }, data }),
  ]);
}

async function upsertCalendar(s: Scope, teamName: string, ownerUserId: number, input: CalendarInput) {
  const webhook = webhookFor(s);
  // Calendário já existente pode ter assinatura antiga: reusa a reconciliação do tipo individual.
  const reconcileWebhook = async (eventTypeId: number) => {
    // Desligar uma assinatura do tipo é escolha explícita: mudança de URL não cria outra por cima.
    const optedOut = await prisma.webhook.findFirst({
      where: { eventTypeId, ...plainSubscription, active: false },
      select: { id: true },
    });
    if (optedOut) return;
    const { ensureNexusEventTypeWebhook } = await import("./eventTypes");
    await ensureNexusEventTypeWebhook(eventTypeId, webhook);
  };
  const existingTeam = input.eventTypeId ? await findTeam(s) : null;
  if (input.eventTypeId) {
    const owned =
      existingTeam &&
      (await prisma.eventType.findFirst({
        where: { id: input.eventTypeId, teamId: existingTeam.id },
        select: { id: true, metadata: true },
      }));
    if (!owned || isNexusServiceCollective(owned.metadata)) return null;
  }
  const team = await ensureTeam(s, teamName, ownerUserId, input.serviceCollective);
  const data = {
    title: input.title,
    length: input.lengthMinutes,
    description: input.description,
    hidden: input.hidden,
    schedulingType: input.kind === "collective" ? SchedulingType.COLLECTIVE : SchedulingType.ROUND_ROBIN,
    isRRWeightsEnabled: input.kind === "round_robin" && input.distribution === "equal",
  };
  const hosts = await resolveHosts(team.id, input);
  if (input.eventTypeId) {
    await updateCalendar(input.eventTypeId, hosts, data);
    await reconcileWebhook(input.eventTypeId);
    await pruneMembers(team.id);
    return { id: input.eventTypeId };
  }
  // A repeticao de um pedido cuja resposta se perdeu cai no calendario que ele ja criou.
  const marker = input.serviceCollective ? "nexusCollectiveServiceId" : "nexusRequestKey";
  const metadata = {
    [marker]: input.requestKey,
    ...(input.serviceCollective ? { nexusCollectivePageId: input.servicePageId } : {}),
  };
  const findRepeated = () =>
    prisma.eventType.findFirst({
      where: { teamId: team.id, metadata: { path: [marker], equals: input.requestKey } },
      select: { id: true },
    });
  const repeated = await findRepeated();
  if (repeated) {
    await updateCalendar(repeated.id, hosts, input.serviceCollective ? { ...data, metadata } : data);
    await reconcileWebhook(repeated.id);
    await pruneMembers(team.id);
    return repeated;
  }
  const base = input.serviceCollective
    ? `servico-${createHash("sha256").update(input.requestKey).digest("hex").slice(0, 24)}`
    : slugify(input.title) || "calendario";
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug =
      input.serviceCollective || attempt === 0 ? base : `${base}-${randomBytes(2).toString("hex")}`;
    try {
      return await prisma.eventType.create({
        data: {
          ...data,
          slug,
          locations: [],
          metadata,
          team: { connect: { id: team.id } },
          hosts: { create: hosts },
          webhooks: {
            create: { ...webhook, id: randomUUID(), active: true, eventTriggers: WEBHOOK_TRIGGERS },
          },
        },
        select: { id: true },
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      // Dois pedidos iguais ao mesmo tempo: o outro ja criou.
      const raced = await findRepeated();
      if (raced) {
        await reconcileWebhook(raced.id);
        return raced;
      }
      if (input.serviceCollective) throw e;
    }
  }
  throw new Error("nexus-team-event-types: slug indisponivel");
}

async function removeCalendar(s: Scope, eventTypeId: number): Promise<boolean> {
  const team = await findTeam(s);
  if (!team) return false;
  const { count } = await prisma.eventType.deleteMany({ where: { id: eventTypeId, teamId: team.id } });
  if (count > 0) await pruneMembers(team.id);
  return count > 0;
}

/** Devolve a lista atualizada, ou null quando o calendario nao e desta subconta. */
export async function runNexusTeamEventTypeOp(
  ownerUserId: number | null,
  input: NexusTeamEventTypeInput
): Promise<NexusTeamCalendar[] | null> {
  const s = { tenantId: input.tenantId, workspaceKey: input.workspaceKey };
  if (input.op === "upsert") {
    if (ownerUserId === null) return null;
    const saved = await upsertCalendar(s, input.teamName, ownerUserId, input.calendar);
    if (!saved) return null;
    if (input.calendar.serviceCollective) {
      const calendars = (await listCalendars(s)).filter(({ eventTypeId }) => eventTypeId === saved.id);
      const link = input.calendar.publicLink;
      if (!link) return calendars;
      const pageId = input.calendar.servicePageId;
      const serviceId = input.calendar.requestKey;
      if (!pageId || calendars.length !== 1) return null;
      // A repetição só vale para o mesmo par, no mesmo escopo. Nunca trocar a origem de um vínculo.
      const bound = await prisma.$queryRaw<{ id: number }[]>`
          INSERT INTO "NexusPublicCollectiveBinding" AS existing
            ("tenantId","workspaceKey","pageId","serviceId","personalEventTypeId","collectiveEventTypeId","authorizedBy")
          SELECT ${s.tenantId}::uuid, ${s.workspaceKey}, ${pageId}::uuid, ${serviceId}::uuid,
                 ${link.personalEventTypeId}, ${saved.id}, ${link.authorizedBy}::uuid
          FROM "Account"
          WHERE "userId" = ${ownerUserId} AND provider = 'nexus'
            AND "providerAccountId" = ${link.authorizedBy + ":" + s.workspaceKey}
          ON CONFLICT ("tenantId","workspaceKey","pageId","serviceId")
          DO UPDATE SET "authorizedBy" = excluded."authorizedBy"
          WHERE existing."personalEventTypeId" = excluded."personalEventTypeId"
            AND existing."collectiveEventTypeId" = excluded."collectiveEventTypeId"
          RETURNING "collectiveEventTypeId" AS id`;
      return bound.length === 1
        ? calendars.map((calendar) => ({ ...calendar, publicCollective: true as const }))
        : null;
    }
  } else if (input.op === "remove") {
    if (!(await removeCalendar(s, input.eventTypeId))) return null;
  }
  return listCalendars(s);
}
