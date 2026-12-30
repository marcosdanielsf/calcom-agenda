// Atualizado: 2026-12-06 05:59 BRT. Tipo de agendamento de um servico do catalogo do Nexus.
// O catalogo (preco, foto, categoria) e do Nexus; aqui ficam so o que a reserva precisa:
// titulo, duracao, descricao, visibilidade e ordem. Plano no repo do Nexus:
// docs/plans/2026-10-08-1645-agenda-servicos-v2-catalogo-nexus-horario-motor.md.
import { randomBytes, randomUUID } from "node:crypto";
import { MAX_SERVICE_BUFFER_MINUTES } from "@calcom/features/eventtypes/lib/getDefinedBufferTimes";
import slugify from "@calcom/lib/slugify";
import prisma from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";
import { jwtVerify, type KeyLike } from "jose";
import { z } from "zod";
import { NEXUS_EVENT_TYPES_AUDIENCE, NEXUS_SSO_ISSUER, NEXUS_SSO_MAX_TOKEN_TTL_SECONDS } from "./config";
import { WEBHOOK_TRIGGERS, webhookFor } from "./teamEventTypes";
import { NexusSsoTokenError } from "./verifyToken";

export type NexusEventTypesClaims = {
  sub: string;
  email: string;
  name: string | null;
  jti: string;
  exp: number;
  tenantId?: string;
  workspaceKey?: string;
};

// O token prende o corpo pelo claim `bsh` (sha256 hex do corpo exato): token interceptado
// nao carrega outro corpo.
export async function verifyNexusEventTypesToken(
  token: string,
  key: KeyLike,
  bodySha256: string,
  audience: string = NEXUS_EVENT_TYPES_AUDIENCE,
  requireScope = false
): Promise<NexusEventTypesClaims> {
  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: ["EdDSA"],
      issuer: NEXUS_SSO_ISSUER,
      audience,
    });
    const { sub, email, name, jti, iat, exp, bsh } = payload;
    // O emissor canonico do Nexus usa snake_case; camelCase continua aceito durante a transicao.
    const tenantId = payload.tenant_id ?? payload.tenantId;
    const workspaceKey = payload.location_id ?? payload.workspaceKey;
    if (typeof sub !== "string" || !sub) throw new NexusSsoTokenError("sub");
    if (typeof email !== "string" || !email.includes("@")) throw new NexusSsoTokenError("email");
    if (typeof jti !== "string" || !jti) throw new NexusSsoTokenError("jti");
    if (typeof iat !== "number" || typeof exp !== "number") throw new NexusSsoTokenError("times");
    if (exp - iat > NEXUS_SSO_MAX_TOKEN_TTL_SECONDS || exp <= iat) throw new NexusSsoTokenError("ttl");
    if (typeof bsh !== "string" || bsh !== bodySha256) throw new NexusSsoTokenError("bsh");
    const hasAnyScope = tenantId !== undefined || workspaceKey !== undefined;
    let scope: { tenantId: string; workspaceKey: string } | null = null;
    if (
      hasAnyScope &&
      (typeof tenantId !== "string" || !tenantId || typeof workspaceKey !== "string" || !workspaceKey)
    ) {
      throw new NexusSsoTokenError("scope");
    }
    if (typeof tenantId === "string" && tenantId && typeof workspaceKey === "string" && workspaceKey) {
      scope = { tenantId, workspaceKey };
    }
    if (requireScope && !scope) throw new NexusSsoTokenError("scope");
    return {
      sub,
      email,
      name: typeof name === "string" && name ? name : null,
      jti,
      exp,
      ...(scope ?? {}),
    };
  } catch (e) {
    if (e instanceof NexusSsoTokenError) throw e;
    throw new NexusSsoTokenError("invalid");
  }
}

export const nexusEventTypeInputSchema = z
  .object({
    nexusServiceId: z.string().uuid(),
    eventTypeId: z.number().int().positive().nullable(),
    title: z.string().trim().min(1).max(200),
    lengthMinutes: z.number().int().min(1).max(1440),
    description: z.string().max(2000).nullable(),
    hidden: z.boolean(),
    position: z.number().int().min(0).max(100000),
    // Vagas por horario (reserva em grupo). Ausente = nao mexe; nulo = volta a um cliente por horario.
    seatsPerTimeSlot: z.number().int().min(2).max(100).nullable().optional(),
    beforeEventBuffer: z.number().int().min(0).max(MAX_SERVICE_BUFFER_MINUTES).optional(),
    afterEventBuffer: z.number().int().min(0).max(MAX_SERVICE_BUFFER_MINUTES).optional(),
    nexusProcessing: z
      .object({
        inicioMin: z.number().int().positive(),
        duracaoMin: z.number().int().positive(),
      })
      .strict()
      .nullable()
      .optional(),
    // Atendimento em domicilio: true garante a pergunta obrigatoria de endereco na reserva, false
    // tira essa pergunta, ausente = nao mexe nas perguntas (Nexus antigo).
    requireServiceAddress: z.boolean().optional(),
    // Ausente preserva o comportamento de integracoes antigas; presente vira autoridade do motor.
    requiresBookingPayment: z.boolean().optional(),
    // Conta (tenant + subconta) da pagina que criou o servico. Quando vem, a reserva do tipo avisa o
    // Nexus no endereco escopado dessa conta; ausente = comportamento antigo (conta fixa do Nexus).
    tenantId: z.string().uuid().optional(),
    workspaceKey: z.string().min(1).max(100).optional(),
  })
  .strict()
  .refine((v) => (v.tenantId === undefined) === (v.workspaceKey === undefined), {
    message: "tenantId e workspaceKey vem juntos",
  })
  .refine(
    (v) =>
      !v.nexusProcessing ||
      (!v.seatsPerTimeSlot && v.nexusProcessing.inicioMin + v.nexusProcessing.duracaoMin < v.lengthMinutes),
    {
      path: ["nexusProcessing"],
    }
  );

export type NexusEventTypeInput = z.infer<typeof nexusEventTypeInputSchema>;

/** Escopo da conta quando o corpo traz os dois campos; null para corpo antigo. */
export function eventTypeScopeOf(
  input: NexusEventTypeInput
): { tenantId: string; workspaceKey: string } | null {
  return input.tenantId && input.workspaceKey
    ? { tenantId: input.tenantId, workspaceKey: input.workspaceKey }
    : null;
}

/**
 * Deixa UM webhook no tipo, apontando para o endereco escopado da conta. Idempotente: acha o
 * webhook do mesmo destino-base (mesmo que de outra conta, se a pagina mudou) e atualiza; so cria
 * quando nao ha nenhum. Webhook de outro destino, posto por outra pessoa, nao e tocado.
 */
export async function ensureNexusEventTypeWebhook(
  eventTypeId: number,
  webhook: { subscriberUrl: string; secret: string }
): Promise<void> {
  const base = webhook.subscriberUrl.split("?")[0];
  const existing = await prisma.webhook.findMany({
    where: { eventTypeId, subscriberUrl: { startsWith: base } },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const data = { ...webhook, active: true, eventTriggers: WEBHOOK_TRIGGERS };
  if (existing.length > 0) {
    await prisma.webhook.update({ where: { id: existing[0].id }, data });
    // Webhook nao tem unique por tipo e destino: duas chamadas ao mesmo tempo podem ter criado dois.
    // Sobrando um por destino, a reserva nao avisa o Nexus duas vezes.
    if (existing.length > 1) {
      await prisma.webhook.deleteMany({ where: { id: { in: existing.slice(1).map((w) => w.id) } } });
    }
    return;
  }
  await prisma.webhook.create({
    data: { ...data, id: randomUUID(), eventType: { connect: { id: eventTypeId } } },
  });
}

/**
 * Deixa UM webhook de NIVEL DE USUARIO (userId preenchido, eventTypeId nulo) na conta, com o mesmo
 * endereco, gatilhos e segredo do webhook por tipo. Cobre servico criado dentro da tela do proprio
 * motor, que nao passa pela rota do Nexus e nascia sem aviso. Idempotente como o do tipo: acha pelo
 * destino-base, atualiza e apara duplicata; so cria quando nao ha nenhum.
 *
 * Duplicidade com o webhook por tipo: o getWebhooks do cal.com junta os dois sem olhar o destino.
 * O dedupe por conteudo mora la (packages/features/webhooks/lib/getWebhooks.ts).
 */
export async function ensureNexusUserWebhook(
  userId: number,
  webhook: { subscriberUrl: string; secret: string }
): Promise<void> {
  const base = webhook.subscriberUrl.split("?")[0];
  const existing = await prisma.webhook.findMany({
    where: { userId, eventTypeId: null, teamId: null, subscriberUrl: { startsWith: base } },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const data = { ...webhook, active: true, eventTriggers: WEBHOOK_TRIGGERS };
  if (existing.length > 0) {
    await prisma.webhook.update({ where: { id: existing[0].id }, data });
    if (existing.length > 1) {
      await prisma.webhook.deleteMany({ where: { id: { in: existing.slice(1).map((w) => w.id) } } });
    }
    return;
  }
  await prisma.webhook.create({ data: { ...data, id: randomUUID(), user: { connect: { id: userId } } } });
}

// A Agenda ordena por `position` decrescente; no Nexus a ordem 0 vem primeiro.
const POSITION_TOPO = 100000;

// Nome da pergunta: o Nexus le a resposta em payload.responses.serviceAddress.value no webhook.
export const SERVICE_ADDRESS_FIELD_NAME = "serviceAddress";
const SERVICE_ADDRESS_DEFAULT_LABEL = "Endereço do atendimento";

type BookingFieldItem = Record<string, unknown>;

// Servico de campo precisa de telefone para virar visita: a pergunta de sistema passa a obrigatoria e visivel.
const PHONE_FIELD_NAME = "attendeePhoneNumber";
const REQUIRED_PHONE_FIELD: BookingFieldItem = {
  defaultLabel: "phone_number",
  type: "phone",
  name: PHONE_FIELD_NAME,
  required: true,
  hidden: false,
  editable: "system-but-optional",
  sources: [{ label: "Default", id: "default", type: "default" }],
};

function isRequiredAndVisible(field: BookingFieldItem | undefined): boolean {
  return Boolean(field) && field?.required === true && field?.hidden !== true;
}

/**
 * Devolve a lista de `bookingFields` a gravar, ou null quando nada muda. Mexe so na pergunta
 * `serviceAddress` e, quando ela e pedida, garante o telefone obrigatorio e visivel logo antes dela:
 * as outras perguntas do dono e os demais campos de sistema ficam como estao. Os campos de sistema
 * que faltam na lista gravada sao acrescentados na leitura por getBookingFieldsWithSystemFields.
 * Desligar remove so o endereco: o telefone fica como esta, porque o dono pode querer mante-lo.
 */
export function bookingFieldsWithServiceAddress(
  current: unknown,
  requireServiceAddress: boolean
): Prisma.InputJsonObject[] | null {
  const fields: BookingFieldItem[] = Array.isArray(current)
    ? current.filter((f): f is BookingFieldItem => typeof f === "object" && f !== null)
    : [];
  const index = fields.findIndex((f) => f.name === SERVICE_ADDRESS_FIELD_NAME);
  if (!requireServiceAddress) {
    if (index === -1) return null;
    return fields.filter((_, i) => i !== index) as Prisma.InputJsonObject[];
  }
  const phone = fields.find((f) => f.name === PHONE_FIELD_NAME);
  if (isRequiredAndVisible(fields[index]) && isRequiredAndVisible(phone)) return null;
  const address: BookingFieldItem =
    index === -1
      ? {
          name: SERVICE_ADDRESS_FIELD_NAME,
          type: "address",
          label: SERVICE_ADDRESS_DEFAULT_LABEL,
          required: true,
          hidden: false,
          editable: "user",
          sources: [{ id: "user", type: "user", label: "User", fieldRequired: true }],
        }
      : // Mantem o rotulo e o resto que o dono editou: so garante obrigatoria e visivel.
        { ...fields[index], required: true, hidden: false };
  const next: BookingFieldItem[] = [];
  const others = fields.filter((_, i) => i !== index);
  const addressAt = index === -1 ? others.length : index;
  others.forEach((f, i) => {
    if (i === addressAt) next.push(...(phone ? [] : [REQUIRED_PHONE_FIELD]), address);
    next.push(f.name === PHONE_FIELD_NAME ? { ...f, required: true, hidden: false } : f);
  });
  if (addressAt >= others.length) next.push(...(phone ? [] : [REQUIRED_PHONE_FIELD]), address);
  return next as Prisma.InputJsonObject[];
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: unknown }).code === "P2002";
}

/**
 * Cria ou atualiza, na conta do dono, o tipo de agendamento do servico. Casa primeiro pelo id
 * que o Nexus ja guardou e depois pelo `nexusServiceId` gravado no metadata, para que a
 * repeticao depois de uma resposta perdida nao crie um segundo tipo. O slug nao muda ao
 * renomear: o link publico de reserva continua valendo.
 */
export async function upsertNexusEventType(
  userId: number,
  input: NexusEventTypeInput
): Promise<{ eventTypeId: number; slug: string }> {
  const select = { id: true, slug: true, bookingFields: true, metadata: true } as const;
  let existing = input.eventTypeId
    ? await prisma.eventType.findFirst({ where: { id: input.eventTypeId, userId }, select })
    : null;
  if (!existing) {
    existing = await prisma.eventType.findFirst({
      where: { userId, metadata: { path: ["nexusServiceId"], equals: input.nexusServiceId } },
      select,
    });
  }
  const data = {
    title: input.title,
    length: input.lengthMinutes,
    description: input.description,
    hidden: input.hidden,
    position: POSITION_TOPO - input.position,
    ...(input.beforeEventBuffer === undefined ? {} : { beforeEventBuffer: input.beforeEventBuffer }),
    ...(input.afterEventBuffer === undefined ? {} : { afterEventBuffer: input.afterEventBuffer }),
    ...(input.seatsPerTimeSlot === undefined
      ? {}
      : input.seatsPerTimeSlot === null
        ? { seatsPerTimeSlot: null }
        : {
            seatsPerTimeSlot: input.seatsPerTimeSlot,
            seatsShowAttendees: false,
            seatsShowAvailabilityCount: true,
            // Assento nao combina com recorrencia nem com confirmacao: o cal.com recusa toda reserva com 400.
            // A tela da Agenda desliga isso sozinha; aqui o upsert fala direto com o banco e precisa fazer o mesmo.
            recurringEvent: Prisma.DbNull,
            requiresConfirmation: false,
          }),
  };
  // Ausente = nao toca nas perguntas (compatibilidade com o Nexus que nao manda o campo).
  const bookingFields =
    input.requireServiceAddress === undefined
      ? null
      : bookingFieldsWithServiceAddress(existing?.bookingFields ?? null, input.requireServiceAddress);
  const withFields = bookingFields ? { ...data, bookingFields } : data;
  const currentMetadata =
    existing?.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
      ? existing.metadata
      : {};
  const metadata = {
    ...currentMetadata,
    nexusServiceId: input.nexusServiceId,
    ...(input.nexusProcessing === undefined
      ? {}
      : {
          nexusProcessing: input.nexusProcessing
            ? `${input.nexusProcessing.inicioMin}:${input.nexusProcessing.duracaoMin}`
            : null,
        }),
    ...(input.requiresBookingPayment === undefined
      ? {}
      : { requiresBookingPayment: input.requiresBookingPayment }),
  } satisfies Prisma.InputJsonObject;
  if (existing) {
    const updated = await prisma.eventType.update({
      where: { id: existing.id },
      data:
        input.requiresBookingPayment === undefined && input.nexusProcessing === undefined
          ? withFields
          : { ...withFields, metadata },
      select,
    });
    return { eventTypeId: updated.id, slug: updated.slug };
  }
  const base = slugify(input.title) || "servico";
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = attempt === 0 ? base : `${base}-${randomBytes(2).toString("hex")}`;
    try {
      const created = await prisma.eventType.create({
        data: {
          ...withFields,
          slug,
          locations: [],
          metadata,
          owner: { connect: { id: userId } },
          users: { connect: { id: userId } },
        },
        select,
      });
      return { eventTypeId: created.id, slug: created.slug };
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
    }
  }
  throw new Error("nexus-event-types: slug indisponivel");
}
