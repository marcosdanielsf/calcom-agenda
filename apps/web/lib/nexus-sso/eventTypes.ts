// Atualizado: 2026-12-06 05:59 BRT. Tipo de agendamento de um servico do catalogo do Nexus.
// O catalogo (preco, foto, categoria) e do Nexus; aqui ficam so o que a reserva precisa:
// titulo, duracao, descricao, visibilidade e ordem. Plano no repo do Nexus:
// docs/plans/2026-10-08-1645-agenda-servicos-v2-catalogo-nexus-horario-motor.md.
import { seatAllowedLocations } from "@calcom/app-store/locations";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import { MAX_SERVICE_BUFFER_MINUTES } from "@calcom/features/eventtypes/lib/getDefinedBufferTimes";
import { NEXUS_FORM_PREFIX } from "@calcom/features/bookings/lib/nexusFormFields";
import { MAX_EVENT_DURATION_MINUTES, MIN_EVENT_DURATION_MINUTES } from "@calcom/lib/constants";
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
    nexusServiceTipo: z.enum(["servico", "aluguel"]).optional(),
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
    // Perguntas do formulario do Nexus. Ausente = nao mexe; lista vazia = tira as que o Nexus criou.
    nexusFormFields: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            type: z.enum(["text", "textarea", "radio", "checkbox", "select"]),
            label: z.string().trim().min(1).max(300),
            required: z.boolean(),
            placeholder: z.string().max(200).optional(),
            options: z.array(z.string().min(1).max(200)).min(1).max(101).optional(),
          })
          .strict()
          .refine((f) => (f.type === "text" || f.type === "textarea") !== Boolean(f.options))
      )
      .max(60)
      .optional(),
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

const plainDraftText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((text) => !/[<>]|https?:\/\/|www\.|\]\s*\(/i.test(text));
const draftSchema = z
  .object({
    title: plainDraftText(100).refine(
      (text) => new RegExp("[\\p{L}\\p{N}]", "u").test(text) && !/[\r\n]/.test(text)
    ),
    length: z.number().int().min(MIN_EVENT_DURATION_MINUTES).max(MAX_EVENT_DURATION_MINUTES),
    description: plainDraftText(500),
  })
  .strict();

export async function requestCalendarDraft(userId: number, input: string) {
  const request = z.string().trim().min(1).max(600).safeParse(input);
  const invalid = { error: "agenda_ai_invalid" } as const;
  const unavailable = { error: "agenda_ai_error" } as const;
  const reopen = { error: "agenda_ai_session" } as const;
  if (!request.success) return invalid;
  try {
    const base = new URL(process.env.NEXUS_AGENDA_MOTOR_WEBHOOK_URL?.trim() ?? "");
    const local = process.env.NODE_ENV !== "production" && base.hostname === "127.0.0.1";
    if ((!local && base.protocol !== "https:") || base.username || base.password || base.search || base.hash)
      return unavailable;
    const hooks = await prisma.webhook.findMany({
      where: {
        userId,
        eventTypeId: null,
        teamId: null,
        appId: null,
        platform: false,
        platformOAuthClientId: null,
        payloadTemplate: null,
        active: true,
        subscriberUrl: { startsWith: `${base.href}?` },
      },
      select: { subscriberUrl: true, secret: true },
      take: 2,
    });
    if (hooks.length !== 1) return reopen;
    const stored = new URL(hooks[0].subscriberUrl);
    const tenantId = stored.searchParams.get("tenant");
    const workspaceKey = stored.searchParams.get("workspace");
    if (
      !tenantId ||
      !z.string().uuid().safeParse(tenantId).success ||
      !workspaceKey ||
      workspaceKey.length > 100
    )
      return reopen;
    // A user-editable subscription cannot authorize a different account.
    const expected = webhookFor({ tenantId, workspaceKey });
    if (expected.subscriberUrl !== stored.href || expected.secret !== hooks[0].secret) return reopen;
    const endpoint = new URL("/api/nexus/agenda/motor/calendario/rascunho", base.origin);
    endpoint.search = stored.search;
    const body = JSON.stringify({ request: request.data, expiresAt: Math.floor(Date.now() / 1000) + 25 });
    const signature = createHmac("sha256", expected.secret)
      .update(`agenda-calendar-draft:v1:${body}`)
      .digest("hex");
    const response = await fetch(endpoint, {
      method: "POST",
      body,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(25000),
      headers: { "Content-Type": "application/json", "x-cal-signature-256": signature },
    });
    if (response.status === 412) return { error: "agenda_ai_key" } as const;
    if (response.status === 429) return { error: "agenda_ai_limit" } as const;
    if (response.status === 401 || response.status === 400) return reopen;
    const result: unknown = await response.json().catch(() => null);
    if (!response.ok)
      return response.status === 502 &&
        z.object({ error: z.literal("draft_invalid") }).safeParse(result).success
        ? invalid
        : unavailable;
    const draft = draftSchema.safeParse(result);
    if (!draft.success) return invalid;
    const slug = slugify(draft.data.title);
    if (!slug) return invalid;
    return { draft: { ...draft.data, slug } };
  } catch {
    return unavailable;
  }
}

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
 * webhook do mesmo destino-base e escopo e atualiza; so cria quando nao ha nenhum.
 * Webhook de outra subconta ou destino nao e repontado.
 */
export async function ensureNexusEventTypeWebhook(
  eventTypeId: number,
  webhook: { subscriberUrl: string; secret: string }
): Promise<void> {
  await ensureSubscription({ eventTypeId }, webhook);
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
  await ensureSubscription({ userId, eventTypeId: null }, webhook);
}

async function ensureSubscription(
  target: { userId: number; eventTypeId: null } | { eventTypeId: number },
  webhook: { subscriberUrl: string; secret: string }
) {
  const base = webhook.subscriberUrl.split("?")[0];
  const where = {
    ...target,
    teamId: null,
    appId: null,
    platform: false,
    platformOAuthClientId: null,
    payloadTemplate: null,
    OR: [{ subscriberUrl: base }, { subscriberUrl: { startsWith: `${base}?` } }],
  };
  const existing = await prisma.webhook.findMany({
    where,
    select: { id: true, active: true, eventTriggers: true, subscriberUrl: true },
    orderBy: { id: "asc" },
  });
  if (target.eventTypeId && existing.length) {
    const desired = new URL(webhook.subscriberUrl).searchParams;
    for (const row of existing) {
      const saved = new URL(row.subscriberUrl).searchParams;
      if (
        (saved.has("tenant") || saved.has("workspace")) &&
        (saved.get("tenant") !== desired.get("tenant") || saved.get("workspace") !== desired.get("workspace"))
      ) {
        throw new Error("nexus-event-types: webhook de outra subconta");
      }
    }
  }
  if (!existing.length) {
    // Dois upserts do mesmo calendário podem ler vazio juntos. O id estável impede duas assinaturas ativas.
    const eventTypeId = target.eventTypeId;
    const hash = eventTypeId
      ? createHash("sha256").update(`nexus-webhook:${eventTypeId}:${base}`).digest("hex")
      : null;
    const id = hash
      ? `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
      : randomUUID();
    try {
      await prisma.webhook.create({
        data: { ...target, ...webhook, active: true, eventTriggers: WEBHOOK_TRIGGERS, id },
      });
    } catch (error) {
      if (
        !hash ||
        !(typeof error === "object" && error !== null && "code" in error && error.code === "P2002")
      )
        throw error;
      const winner = await prisma.webhook.findUnique({
        where: { id },
        select: { eventTypeId: true, subscriberUrl: true, secret: true, active: true },
      });
      if (
        winner?.eventTypeId !== eventTypeId ||
        winner.subscriberUrl !== webhook.subscriberUrl ||
        winner.secret !== webhook.secret ||
        !winner.active
      )
        throw error;
    }
    return;
  }
  // An inactive row is a deliberate opt-out, including when disabled between read and update.
  const [first, ...duplicates] = existing.filter((row) => row.active);
  if (!first) return;
  const eventTriggers = Array.from(new Set([...WEBHOOK_TRIGGERS, ...first.eventTriggers]));
  const updated = await prisma.webhook.updateMany({
    where: { ...where, id: first.id, active: true },
    data: { ...webhook, eventTriggers },
  });
  if (updated.count && duplicates.length) {
    await prisma.webhook.deleteMany({
      where: { ...where, active: true, id: { in: duplicates.map((row) => row.id) } },
    });
  }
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

type NexusFormField = NonNullable<NexusEventTypeInput["nexusFormFields"]>[number];

/**
 * Troca so as perguntas que o Nexus criou (prefixo no nome): as do dono e as de sistema ficam.
 * Devolve null quando nao ha nada do Nexus para gravar nem para tirar.
 */
export function bookingFieldsWithNexusForm(
  current: unknown,
  form: NexusFormField[]
): Prisma.InputJsonObject[] | null {
  const fields: BookingFieldItem[] = Array.isArray(current)
    ? current.filter((f): f is BookingFieldItem => typeof f === "object" && f !== null)
    : [];
  const others = fields.filter((f) => !String(f.name).startsWith(NEXUS_FORM_PREFIX));
  if (!form.length && others.length === fields.length) return null;
  const ours = form.map((field) => ({
    name: NEXUS_FORM_PREFIX + field.id,
    type: field.type,
    label: field.label,
    required: field.required,
    hidden: false,
    editable: "user",
    sources: [{ id: "nexus-form", type: "user", label: "Nexus", fieldRequired: field.required }],
    ...(field.placeholder ? { placeholder: field.placeholder } : {}),
    // O valor gravado no compromisso e o proprio texto da opcao.
    ...(field.options ? { options: field.options.map((label) => ({ label, value: label })) } : {}),
  }));
  return [...others, ...ours] as Prisma.InputJsonObject[];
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
  const select = { id: true, slug: true, bookingFields: true, metadata: true, locations: true } as const;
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
  const addressFields =
    input.requireServiceAddress === undefined
      ? null
      : bookingFieldsWithServiceAddress(existing?.bookingFields ?? null, input.requireServiceAddress);
  const formFields =
    input.nexusFormFields === undefined
      ? null
      : bookingFieldsWithNexusForm(addressFields ?? existing?.bookingFields ?? null, input.nexusFormFields);
  const bookingFields = formFields ?? addressFields;
  // Turning a type into a class drops the locations a participant would fill in.
  const stored = input.seatsPerTimeSlot && Array.isArray(existing?.locations) ? existing.locations : null;
  const allowed = stored ? seatAllowedLocations(stored as { type: string }[]) : null;
  const withFields = {
    ...data,
    ...(bookingFields ? { bookingFields } : {}),
    ...(allowed && allowed.length !== stored?.length ? { locations: allowed } : {}),
  };
  const currentMetadata =
    existing?.metadata && typeof existing.metadata === "object" && !Array.isArray(existing.metadata)
      ? existing.metadata
      : {};
  const metadata = {
    ...currentMetadata,
    nexusServiceId: input.nexusServiceId,
    ...(input.nexusServiceTipo === undefined ? {} : { nexusServiceTipo: input.nexusServiceTipo }),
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
        input.requiresBookingPayment === undefined &&
        input.nexusProcessing === undefined &&
        input.nexusServiceTipo === undefined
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
