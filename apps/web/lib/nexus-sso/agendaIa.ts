// Criado: 2026-11-02 BRT. Operacoes que o agente de IA do Nexus faz na agenda do dono da subconta: ler horarios livres,
// reservar, listar, remarcar e cancelar. Servidor a servidor (rota /api/nexus/agenda-ia). So tipo de agendamento pessoal
// do proprio dono: tipo de outra conta responde como inexistente, igual ao createByOwner.
import { extractBaseEmail } from "@calcom/lib/extract-base-email";
import { GRID_SERIES_FREQUENCIES, type GridSeriesFrequency } from "@calcom/lib/parse-dates";
import { z } from "zod";

const isoDate = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "data invalida");
const timeZone = z.string().min(1).max(64).default("America/Sao_Paulo");
const MAX_GUESTS = 10;
const MAX_CUSTOM_MS = 24 * 3_600_000;
const phone = z.string().regex(/^\+[1-9][0-9]{7,14}$/);
const collectiveIdentity = {
  pageId: z.string().uuid(),
  serviceId: z.string().uuid(),
};
const collectiveBookingKey = { ...collectiveIdentity, requestId: z.string().uuid() };

export const nexusAgendaIaInputSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("slots"),
      eventTypeId: z.number().int().positive(),
      startTime: isoDate,
      endTime: isoDate,
      timeZone,
    })
    .strict(),
  z
    .object({
      op: z.literal("collective_slots"),
      ...collectiveIdentity,
      durationMinutes: z.number().int().min(1).max(1440),
      startTime: isoDate,
      endTime: isoDate,
      timeZone,
    })
    .strict(),
  z
    .object({
      op: z.literal("collective_book"),
      ...collectiveBookingKey,
      durationMinutes: z.number().int().min(1).max(1440),
      start: isoDate,
      timeZone,
      attendee: z
        .object({
          name: z.string().trim().min(1).max(120),
          email: z.string().email().max(254).optional(),
          phone,
        })
        .strict(),
      notes: z.string().max(2000).optional(),
    })
    .strict(),
  z.object({ op: z.literal("collective_read"), ...collectiveBookingKey }).strict(),
  z
    .object({
      op: z.literal("book"),
      eventTypeId: z.number().int().positive(),
      start: isoDate,
      timeZone,
      attendee: z
        .object({
          name: z.string().trim().min(1).max(200),
          email: z.string().email().max(254).optional(),
          phone: phone.optional(),
        })
        .strict()
        .refine((a) => !!a.email || !!a.phone, "email ou telefone"),
      notes: z.string().max(2000).optional(),
      // Opcionais e aditivos: sem eles a reserva sai exatamente como antes.
      title: z.string().trim().min(1).max(200).optional(),
      end: isoDate.optional(),
      guests: z.array(z.string().trim().email().max(254)).max(MAX_GUESTS).optional(),
      status: z.literal("unconfirmed").optional(),
      // Série. `requestId` é a chave da operação: repetir o mesmo pedido relê a série, sem gravar nem avisar de novo.
      recurrence: z
        .object({
          frequency: z.enum(GRID_SERIES_FREQUENCIES),
          count: z.number().int().min(2).max(30),
          requestId: z.string().uuid(),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({ op: z.literal("list"), email: z.string().email().max(254).optional(), phone: phone.optional() })
    .strict(),
  z
    .object({
      op: z.literal("booking_state"),
      uids: z.array(z.string().trim().min(8).max(64)).min(1).max(50),
    })
    .strict(),
  z
    .object({
      op: z.literal("reschedule"),
      uid: z.string().min(8).max(64),
      start: isoDate,
      timeZone,
      // Opcionais: ausentes, a reserva remarcada mantem o que tinha.
      end: isoDate.optional(),
      title: z.string().trim().min(1).max(200).optional(),
      notes: z.string().max(2000).optional(),
      guests: z.array(z.string().trim().email().max(254)).max(MAX_GUESTS).optional(),
    })
    .strict(),
  // Edicao sem mudar o horario. `guests` e a lista final: quem falta sai, quem e novo entra. `notes` vazio apaga.
  z
    .object({
      op: z.literal("update"),
      uid: z.string().min(8).max(64),
      title: z.string().trim().min(1).max(200).optional(),
      notes: z.string().max(2000).optional(),
      guests: z.array(z.string().trim().email().max(254)).max(MAX_GUESTS).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("cancel"),
      uid: z.string().min(8).max(64),
      reason: z.string().max(500).optional(),
    })
    .strict(),
  // Presenca do participante numa reserva que ja comecou (Compareceu ou Nao compareceu nas Automacoes do Nexus).
  z
    .object({ op: z.literal("attendance"), uid: z.string().min(8).max(64), noShow: z.boolean() })
    .strict(),
  z
    .object({
      op: z.literal("decide"),
      uid: z.string().min(8).max(64),
      decision: z.enum(["confirm", "reject"]),
    })
    .strict(),
]);
export type NexusAgendaIaInput = z.infer<typeof nexusAgendaIaInputSchema>;
export type PublicCollectiveBookingResult = {
  uid: string;
  organizerId: number | null;
  startTime: string;
  endTime: string;
  status: string;
};

export class NexusAgendaIaError extends Error {
  constructor(
    public readonly code:
      | "not_found"
      | "slot_unavailable"
      | "clinical_return_requires_correlated_flow"
      | "custom_time_unsupported"
      | "owner_unavailable"
      | "calendar_unavailable"
      | "time_out_of_bounds"
      | "invalid_duration"
      | "title_invalid"
      | "guests_disabled"
      | "guests_invalid"
      | "guests_need_attendee_email"
      | "guests_not_included"
      | "booking_decision_unavailable"
      | "recurrence_unsupported_fields"
      | "recurrence_unavailable"
      | "recurrence_invalid_time"
      | "series_in_progress"
      | "series_unverified"
      | "series_request_mismatch"
      | "series_rolled_back"
      | "failed",
    public readonly status: number,
    /** Campos extras da resposta de erro (datas em conflito de uma série). */
    public readonly details?: { conflicts: string[] }
  ) {
    super(code);
  }
}

export type AgendaIaBooking = {
  uid: string;
  startTime: string;
  endTime: string;
  status: string;
  title: string;
  eventTypeId: number | null;
  attendee: { name: string; email: string; phone?: string } | null;
  clinicalReturn: boolean;
  notes?: string;
  /** E-mails dos participantes alem do principal. */
  guests?: string[];
  /** Reserva criada em horario personalizado pelo proprio servidor (marca no metadata); so ela mantem duracao diferente ao remarcar. */
  customLength?: boolean;
  canDecide?: boolean;
};

export type AgendaIaSeriesInput = {
  ownerId: number;
  eventTypeId: number;
  start: string;
  end: string;
  timeZone: string;
  attendee: { name: string; email?: string; phone?: string };
  notes?: string;
  title?: string;
  recurrence: { frequency: GridSeriesFrequency; count: number; requestId: string };
};

export type AgendaIaSeriesResult = {
  uid: string | null;
  seriesId: string;
  seriesState: "complete" | "partial";
  count: number;
  occurrences: { uid: string; start: string; end: string; status: string }[];
  notified?: boolean;
};

export interface AgendaIaDeps {
  /** Série pelo mesmo caminho da grade: conflito em qualquer data não grava nada. */
  createSeries?(input: AgendaIaSeriesInput): Promise<AgendaIaSeriesResult>;
  /** Dono do tipo de agendamento, ou null quando ele nao existe. */
  eventTypeOwner(eventTypeId: number): Promise<number | null>;
  personalBookingRetired?(eventTypeId: number): Promise<boolean>;
  collectiveSlots?(
    ownerId: number,
    input: Extract<NexusAgendaIaInput, { op: "collective_slots" }>
  ): Promise<Record<string, { time: string }[]>>;
  collectiveBook?(
    ownerId: number,
    input: Extract<NexusAgendaIaInput, { op: "collective_book" }>
  ): Promise<{
    booking: PublicCollectiveBookingResult;
  }>;
  collectiveRead?(
    ownerId: number,
    input: Extract<NexusAgendaIaInput, { op: "collective_read" }>
  ): Promise<{
    booking: PublicCollectiveBookingResult | null;
  }>;
  eventTypeDuration(eventTypeId: number): Promise<number | null>;
  /** Regras do tipo para os campos extras: convidados, dono e se o trava por profissional vale para ele. */
  eventTypePolicy(
    eventTypeId: number,
    ownerId: number
  ): Promise<{ disableGuests: boolean; ownerEmail: string | null; lockable: boolean } | null>;
  /** Convidados que o servico de reserva descartaria em silencio (lista de bloqueio ou conta que exige verificacao). */
  droppedGuests(emails: string[]): Promise<string[]>;
  /**
   * Ocupacao real do dono em [start, end): reservas dele (como organizador ou participante), agendas externas
   * conectadas, folgas dos tipos e ausencia. Falha de agenda externa LANCA (nunca vira "livre").
   */
  ownerBusy(input: {
    ownerId: number;
    eventTypeId: number;
    start: Date;
    end: Date;
    excludeUid?: string;
  }): Promise<"free" | "busy" | "out_of_office">;
  withProfessionalLock<T>(ownerId: number, action: () => Promise<T>): Promise<T>;
  hasProfessionalConflict(input: {
    ownerId: number;
    eventTypeId: number;
    start: Date;
    end: Date;
    excludeUid?: string;
  }): Promise<boolean>;
  slots(input: {
    eventTypeId: number;
    startTime: string;
    endTime: string;
    timeZone: string;
  }): Promise<Record<string, { time: string }[]>>;
  createBooking(input: {
    ownerId: number;
    eventTypeId: number;
    start: string;
    timeZone: string;
    name: string;
    email: string;
    noEmail?: boolean;
    phone?: string;
    notes?: string;
    rescheduleUid?: string;
    title?: string;
    end?: string;
    guests?: string[];
    status?: "unconfirmed";
    /** Horario ou duracao fora do padrao do tipo: so o expediente deixa de valer, a ocupacao foi conferida antes. */
    relaxed?: boolean;
  }): Promise<{ uid: string | null }>;
  cancelBooking(input: { ownerId: number; uid: string; reason?: string }): Promise<{ success: boolean }>;
  decideBooking(input: {
    ownerId: number;
    uid: string;
    decision: "confirm" | "reject";
    now: Date;
  }): Promise<{ uid: string; status: "accepted" | "rejected" }>;
  /** Grava titulo, observacoes e convidados e atualiza a agenda externa. So os campos presentes mudam. */
  updateBooking(input: {
    ownerId: number;
    uid: string;
    title?: string;
    notes?: string;
    addGuests: string[];
    removeGuests: string[];
  }): Promise<void>;
  /** Marca a falta do participante pelo mesmo servico da tela; devolve o valor gravado, ou null quando nao gravou. */
  markAttendance(input: {
    ownerId: number;
    eventTypeId: number | null;
    uid: string;
    email: string;
    noShow: boolean;
  }): Promise<boolean | null>;
  bookingStates(
    ownerId: number,
    uids: string[]
  ): Promise<
    {
      uid: string;
      title: string;
      status: "accepted" | "pending" | "cancelled" | "rejected";
      attendance?: "showed" | "noshow";
      attendee: { email: string; phone: string | null };
    }[]
  >;
  /** Reservas futuras do dono em que a pessoa participa, por e-mail ou telefone. */
  findBookings(input: {
    ownerId: number;
    email?: string;
    phone?: string;
    uid?: string;
    now: Date;
  }): Promise<AgendaIaBooking[]>;
  now?: () => Date;
}

export const PLACEHOLDER_DOMAIN = "@sem-email.invalid";
const MAX_RANGE_MS = 31 * 86_400_000;
// Quebra de linha, controle e chaves: o servico de reserva trata o titulo como modelo e as chaves some em silencio.
const hasInvalidTitleChar = (title: string) =>
  Array.from(title).some((ch) => {
    const code = ch.charCodeAt(0);
    // Inclui NEL (U+0085) e os separadores de linha e paragrafo (U+2028, U+2029).
    return (
      code < 32 ||
      code === 127 ||
      code === 0x85 ||
      code === 0x2028 ||
      code === 0x2029 ||
      ch === "{" ||
      ch === "}"
    );
  });

const baseKey = (email: string) => extractBaseEmail(email.trim()).toLowerCase();

/** O horario pedido esta entre os livres do tipo? (sem isso, e horario fora do padrao). */
async function onGrid(deps: AgendaIaDeps, eventTypeId: number, start: string, timeZone: string) {
  const startMs = Date.parse(start);
  const byDay = await deps.slots({
    eventTypeId,
    startTime: new Date(startMs - 3_600_000).toISOString(),
    endTime: new Date(startMs + 3_600_000).toISOString(),
    timeZone,
  });
  return Object.values(byDay)
    .flat()
    .some((slot) => Date.parse(slot.time) === startMs);
}

/**
 * Confere se o dono esta livre no intervalo de uma reserva em horario personalizado.
 *
 * Limites do contrato (conhecidos, nao cobertos aqui):
 * - reserva publica de tipo individual nao mapeado do mesmo dono nao passa pelo trava do profissional (ver proposta de
 *   trava por dono), entao ha uma janela curta entre esta conferencia e o insert;
 * - convidado que o servico de reserva passou a descartar depois da reserva some no reagendamento.
 */
export async function requireOwnerFree(
  deps: AgendaIaDeps,
  input: { ownerId: number; eventTypeId: number; start: Date; end: Date; excludeUid?: string }
) {
  let state: Awaited<ReturnType<AgendaIaDeps["ownerBusy"]>>;
  try {
    state = await deps.ownerBusy(input);
  } catch {
    // Agenda externa fora do ar: sem saber se esta ocupado, recusa (nunca assume livre).
    throw new NexusAgendaIaError("calendar_unavailable", 503);
  }
  if (state === "busy") throw new NexusAgendaIaError("slot_unavailable", 409);
  if (state === "out_of_office") throw new NexusAgendaIaError("owner_unavailable", 409);
}

/** Convidados: tipo que nao aceita, sem e-mail do participante, repetidos, o proprio dono ou descartados pelo servico de reserva. */
async function checkGuests(
  deps: AgendaIaDeps,
  input: { guests?: string[]; attendee: { email?: string } },
  policy: { disableGuests: boolean; ownerEmail: string | null } | null
) {
  const guests = input.guests ?? [];
  if (policy?.disableGuests) throw new NexusAgendaIaError("guests_disabled", 400);
  // Sem e-mail do participante o aviso por e-mail fica desligado e o convidado nao receberia nada: recusa em vez de calar.
  if (!input.attendee.email || input.attendee.email.endsWith(PLACEHOLDER_DOMAIN))
    throw new NexusAgendaIaError("guests_need_attendee_email", 400);
  const keys = guests.map(baseKey);
  const forbidden = new Set([
    baseKey(input.attendee.email),
    ...(policy?.ownerEmail ? [baseKey(policy.ownerEmail)] : []),
  ]);
  if (new Set(keys).size !== keys.length || keys.some((k) => forbidden.has(k)))
    throw new NexusAgendaIaError("guests_invalid", 400);
  if ((await deps.droppedGuests(guests)).length) throw new NexusAgendaIaError("guests_not_included", 422);
  return guests;
}

export async function runNexusAgendaIaOp(ownerId: number, input: NexusAgendaIaInput, deps: AgendaIaDeps) {
  const now = (deps.now ?? (() => new Date()))();
  const owns = async (eventTypeId: number) => {
    if ((await deps.eventTypeOwner(eventTypeId)) !== ownerId) throw new NexusAgendaIaError("not_found", 404);
  };
  const newPersonalBookingAllowed = async (eventTypeId: number) => {
    await owns(eventTypeId);
    if (await deps.personalBookingRetired?.(eventTypeId)) throw new NexusAgendaIaError("not_found", 404);
  };
  switch (input.op) {
    case "collective_book":
      if (!deps.collectiveBook) throw new NexusAgendaIaError("calendar_unavailable", 503);
      if (Date.parse(input.start) <= now.getTime()) throw new NexusAgendaIaError("slot_unavailable", 409);
      return deps.collectiveBook(ownerId, input);
    case "collective_read":
      if (!deps.collectiveRead) throw new NexusAgendaIaError("calendar_unavailable", 503);
      return deps.collectiveRead(ownerId, input);
    case "decide":
      return deps.decideBooking({ ownerId, uid: input.uid, decision: input.decision, now });
    case "slots":
    case "collective_slots": {
      const start = Date.parse(input.startTime),
        end = Date.parse(input.endTime);
      if (end <= start || end - start > MAX_RANGE_MS) throw new NexusAgendaIaError("failed", 400);
      const byDay = await (input.op === "collective_slots"
        ? deps.collectiveSlots?.(ownerId, input)
        : newPersonalBookingAllowed(input.eventTypeId).then(() => deps.slots(input)));
      if (!byDay) throw new NexusAgendaIaError("calendar_unavailable", 503);
      const times = Object.values(byDay)
        .flat()
        .map((slot) => new Date(slot.time).toISOString());
      return {
        slots: Array.from(new Set(times))
          .filter((t) => Date.parse(t) > now.getTime())
          .sort(),
      };
    }
    case "book": {
      await newPersonalBookingAllowed(input.eventTypeId);
      // Série confere o horário passado depois de reler pelo requestId, para a retentativa achar o que já gravou.
      if (!input.recurrence && Date.parse(input.start) <= now.getTime())
        throw new NexusAgendaIaError("slot_unavailable", 409);
      const duration = await deps.eventTypeDuration(input.eventTypeId);
      if (!duration) throw new NexusAgendaIaError("not_found", 404);
      const startMs = Date.parse(input.start);
      const defaultEndMs = startMs + duration * 60_000;
      // Horario personalizado: fim depois do inicio, em minutos cheios, ate 24 h. A checagem de ocupacao abaixo usa ESTE fim.
      let customEndMs: number | undefined;
      if (input.end !== undefined) {
        const endMs = Date.parse(input.end);
        if (endMs <= startMs || endMs - startMs > MAX_CUSTOM_MS || (endMs - startMs) % 60_000 !== 0)
          throw new NexusAgendaIaError("failed", 400);
        customEndMs = endMs;
      }
      if (input.title !== undefined && hasInvalidTitleChar(input.title))
        throw new NexusAgendaIaError("title_invalid", 400);
      if (input.recurrence) {
        // A série anda no expediente e na duração do tipo, confirmada e sem convidados.
        if (input.guests?.length || input.status || (customEndMs ?? defaultEndMs) !== defaultEndMs)
          throw new NexusAgendaIaError("recurrence_unsupported_fields", 400);
        if (!deps.createSeries) throw new NexusAgendaIaError("calendar_unavailable", 503);
        return deps.createSeries({
          ownerId,
          eventTypeId: input.eventTypeId,
          start: new Date(startMs).toISOString(),
          end: new Date(defaultEndMs).toISOString(),
          timeZone: input.timeZone,
          attendee: input.attendee,
          notes: input.notes,
          title: input.title,
          recurrence: input.recurrence,
        });
      }
      const policy =
        input.guests?.length || customEndMs !== undefined
          ? await deps.eventTypePolicy(input.eventTypeId, ownerId)
          : null;
      if ((input.guests?.length || customEndMs !== undefined) && !policy)
        throw new NexusAgendaIaError("not_found", 404);
      const guests = input.guests?.length ? await checkGuests(deps, input, policy) : undefined;
      // So sai do padrao do tipo quando a duracao difere ou o horario nao esta entre os livres: fim igual ao padrao segue o caminho de hoje.
      let relaxed = false;
      if (customEndMs !== undefined) {
        relaxed =
          customEndMs !== defaultEndMs ||
          !(await onGrid(deps, input.eventTypeId, input.start, input.timeZone));
        // O trava por profissional so existe para tipo individual mapeado: sem ele nao ha como garantir ocupacao.
        if (relaxed && !policy?.lockable) throw new NexusAgendaIaError("custom_time_unsupported", 409);
      }
      const end = relaxed && customEndMs !== undefined ? customEndMs : defaultEndMs;
      return deps.withProfessionalLock(ownerId, async () => {
        const start = new Date(startMs);
        if (
          await deps.hasProfessionalConflict({
            ownerId,
            eventTypeId: input.eventTypeId,
            start,
            end: new Date(end),
          })
        ) {
          throw new NexusAgendaIaError("slot_unavailable", 409);
        }
        if (relaxed)
          await requireOwnerFree(deps, {
            ownerId,
            eventTypeId: input.eventTypeId,
            start,
            end: new Date(end),
          });
        const booking = await create(deps, ownerId, input.eventTypeId, {
          ...input,
          end: undefined,
          ...(relaxed ? { end: new Date(end).toISOString(), relaxed: true } : {}),
          ...(guests ? { guests } : {}),
        });
        return { uid: booking.uid };
      });
    }
    case "booking_state":
      return { bookings: await deps.bookingStates(ownerId, Array.from(new Set(input.uids))) };
    case "list":
      if (!input.email && !input.phone) throw new NexusAgendaIaError("failed", 400);
      return { bookings: await deps.findBookings({ ownerId, email: input.email, phone: input.phone, now }) };
    case "reschedule": {
      const [current] = await deps.findBookings({ ownerId, uid: input.uid, now: new Date(0) });
      if (!current || current.eventTypeId === null) throw new NexusAgendaIaError("not_found", 404);
      if (current.clinicalReturn)
        throw new NexusAgendaIaError("clinical_return_requires_correlated_flow", 409);
      const eventTypeId = current.eventTypeId;
      await owns(eventTypeId);
      if (Date.parse(input.start) <= now.getTime()) throw new NexusAgendaIaError("slot_unavailable", 409);
      if (!current.attendee) throw new NexusAgendaIaError("not_found", 404);
      const attendee = current.attendee;
      const duration = await deps.eventTypeDuration(eventTypeId);
      if (!duration) throw new NexusAgendaIaError("not_found", 404);
      if (input.title !== undefined && hasInvalidTitleChar(input.title))
        throw new NexusAgendaIaError("title_invalid", 400);
      const startMs = Date.parse(input.start);
      let customEndMs: number | undefined;
      if (input.end !== undefined) {
        customEndMs = Date.parse(input.end);
        if (
          customEndMs <= startMs ||
          customEndMs - startMs > MAX_CUSTOM_MS ||
          (customEndMs - startMs) % 60_000 !== 0
        )
          throw new NexusAgendaIaError("failed", 400);
      }
      // So reserva criada em horario personalizado pelo servidor (marca no metadata) mantem a duracao ao remarcar. Sem a marca,
      // o remarcar segue como antes: duracao do tipo, mesmo que a reserva antiga tenha outra (tipo editado, multiplas duracoes).
      const keptMs = Date.parse(current.endTime) - Date.parse(current.startTime);
      const customLength =
        current.customLength === true &&
        Number.isFinite(keptMs) &&
        keptMs > 0 &&
        keptMs !== duration * 60_000;
      const relaxed =
        customEndMs === undefined
          ? customLength
          : customEndMs !== startMs + duration * 60_000 ||
            !(await onGrid(deps, eventTypeId, input.start, input.timeZone));
      const policy =
        relaxed || input.guests?.length ? await deps.eventTypePolicy(eventTypeId, ownerId) : null;
      if (relaxed && !policy?.lockable) throw new NexusAgendaIaError("custom_time_unsupported", 409);
      const guests = input.guests?.length
        ? await checkGuests(deps, { guests: input.guests, attendee }, policy)
        : (input.guests ?? current.guests ?? []);
      // Titulo antigo com chaves seria lido como modelo pelo servico de reserva: nesse caso ele volta ao padrao do tipo.
      const title =
        input.title ?? (current.title && !hasInvalidTitleChar(current.title) ? current.title : undefined);
      const notes = input.notes ?? current.notes;
      return deps.withProfessionalLock(ownerId, async () => {
        const start = new Date(input.start);
        const end = new Date(customEndMs ?? startMs + (customLength ? keptMs : duration * 60_000));
        if (
          await deps.hasProfessionalConflict({ ownerId, eventTypeId, start, end, excludeUid: current.uid })
        ) {
          throw new NexusAgendaIaError("slot_unavailable", 409);
        }
        if (relaxed)
          await requireOwnerFree(deps, { ownerId, eventTypeId, start, end, excludeUid: current.uid });
        const booking = await create(deps, ownerId, eventTypeId, {
          start: input.start,
          timeZone: input.timeZone,
          attendee,
          rescheduleUid: input.uid,
          ...(title ? { title } : {}),
          ...(notes ? { notes } : {}),
          ...(guests.length ? { guests } : {}),
          ...(relaxed ? { end: end.toISOString(), relaxed: true } : {}),
        });
        return { uid: booking.uid };
      });
    }
    case "update": {
      if (input.title === undefined && input.notes === undefined && input.guests === undefined)
        throw new NexusAgendaIaError("failed", 400);
      if (input.title !== undefined && hasInvalidTitleChar(input.title))
        throw new NexusAgendaIaError("title_invalid", 400);
      // Sob o trava, a segunda edicao le a lista ja atualizada: ninguem recebe convite em dobro.
      return deps.withProfessionalLock(ownerId, async () => {
        const [current] = await deps.findBookings({ ownerId, uid: input.uid, now: new Date(0) });
        if (!current?.attendee || current.eventTypeId === null)
          throw new NexusAgendaIaError("not_found", 404);
        if (current.clinicalReturn)
          throw new NexusAgendaIaError("clinical_return_requires_correlated_flow", 409);
        if (current.status !== "accepted" && current.status !== "pending")
          throw new NexusAgendaIaError("not_found", 404);
        await owns(current.eventTypeId);
        const before = current.guests ?? [];
        const wanted = input.guests ?? before;
        const had = new Set(before.map(baseKey));
        const keep = new Set(wanted.map(baseKey));
        const addGuests = wanted.filter((email) => !had.has(baseKey(email)));
        const removeGuests = before.filter((email) => !keep.has(baseKey(email)));
        if (addGuests.length) {
          const policy = await deps.eventTypePolicy(current.eventTypeId, ownerId);
          if (!policy) throw new NexusAgendaIaError("not_found", 404);
          await checkGuests(deps, { guests: wanted, attendee: current.attendee }, policy);
        }
        try {
          await deps.updateBooking({
            ownerId,
            uid: input.uid,
            ...(input.title !== undefined && input.title !== current.title ? { title: input.title } : {}),
            ...(input.notes !== undefined && input.notes !== (current.notes ?? "")
              ? { notes: input.notes }
              : {}),
            addGuests,
            removeGuests,
          });
        } catch (e) {
          // Texto e convidados sao gravados em passos: qualquer falha no meio e efeito incerto, nunca recusa limpa.
          throw e instanceof NexusAgendaIaError ? e : new NexusAgendaIaError("failed", 502);
        }
        return { uid: input.uid };
      });
    }
    case "cancel": {
      const [current] = await deps.findBookings({ ownerId, uid: input.uid, now: new Date(0) });
      if (!current) throw new NexusAgendaIaError("not_found", 404);
      if (current.clinicalReturn)
        throw new NexusAgendaIaError("clinical_return_requires_correlated_flow", 409);
      const done = await deps.cancelBooking({ ownerId, uid: input.uid, reason: input.reason });
      if (!done.success) throw new NexusAgendaIaError("failed", 502);
      return { uid: input.uid, status: "cancelled" };
    }
    case "attendance": {
      const [current] = await deps.findBookings({ ownerId, uid: input.uid, now: new Date(0) });
      if (!current?.attendee) throw new NexusAgendaIaError("not_found", 404);
      if (current.clinicalReturn)
        throw new NexusAgendaIaError("clinical_return_requires_correlated_flow", 409);
      if (current.status !== "accepted" || Date.parse(current.startTime) > now.getTime())
        throw new NexusAgendaIaError("failed", 400);
      const saved = await deps.markAttendance({
        ownerId,
        eventTypeId: current.eventTypeId,
        uid: input.uid,
        email: current.attendee.email,
        noShow: input.noShow,
      });
      if (saved !== input.noShow) throw new NexusAgendaIaError("failed", 502);
      return { uid: input.uid, noShow: saved };
    }
  }
}

async function create(
  deps: AgendaIaDeps,
  ownerId: number,
  eventTypeId: number,
  data: {
    start: string;
    timeZone: string;
    attendee: { name: string; email?: string; phone?: string };
    notes?: string;
    rescheduleUid?: string;
    title?: string;
    end?: string;
    guests?: string[];
    status?: "unconfirmed";
    relaxed?: boolean;
  }
) {
  try {
    // Lead de WhatsApp costuma nao ter e-mail: o cal.com exige um, entao entra um enderecoinvalido de proposito e o aviso por e-mail fica desligado.
    const realEmail =
      data.attendee.email && !data.attendee.email.endsWith(PLACEHOLDER_DOMAIN) ? data.attendee.email : null;
    const digits = (data.attendee.phone ?? "").replace(/\D/g, "");
    const booking = await deps.createBooking({
      ownerId,
      eventTypeId,
      start: data.start,
      timeZone: data.timeZone,
      name: data.attendee.name,
      email: realEmail ?? `${digits || "sem-contato"}${PLACEHOLDER_DOMAIN}`,
      noEmail: !realEmail,
      phone: data.attendee.phone,
      notes: data.notes,
      rescheduleUid: data.rescheduleUid,
      ...(data.title ? { title: data.title } : {}),
      ...(data.end ? { end: data.end } : {}),
      ...(data.guests?.length ? { guests: data.guests } : {}),
      ...(data.status ? { status: data.status } : {}),
      ...(data.relaxed ? { relaxed: true } : {}),
    });
    if (!booking.uid) throw new NexusAgendaIaError("failed", 502);
    return booking as { uid: string };
  } catch (e) {
    if (e instanceof NexusAgendaIaError) throw e;
    // O cal.com recusa com erro de dominio (HttpError 409/400). Os motivos que a tela precisa distinguir saem com codigo proprio;
    // o resto continua como horario indisponivel.
    const status =
      typeof (e as { statusCode?: unknown })?.statusCode === "number"
        ? (e as { statusCode: number }).statusCode
        : 0;
    const message = (e as { message?: unknown })?.message;
    if (status === 400 && message === "booking_time_out_of_bounds_error")
      throw new NexusAgendaIaError("time_out_of_bounds", 422);
    if (status === 400 && message === "Invalid event length")
      throw new NexusAgendaIaError("invalid_duration", 422);
    if (status === 404 && message === "event_type_not_found") throw new NexusAgendaIaError("not_found", 404);
    if (status === 409 || status === 400) throw new NexusAgendaIaError("slot_unavailable", 409);
    throw new NexusAgendaIaError("failed", 502);
  }
}
