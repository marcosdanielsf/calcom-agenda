// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  type AgendaIaBooking,
  type AgendaIaDeps,
  NexusAgendaIaError,
  nexusAgendaIaInputSchema,
  runNexusAgendaIaOp,
} from "./agendaIa";

const NOW = new Date("2026-11-03T12:00:00Z");
const OWNER = 7;
const FUTURE = "2026-11-04T14:00:00.000Z";
const atendido: AgendaIaBooking = {
  uid: "abcdefgh12345678",
  startTime: "2026-11-05T14:00:00.000Z",
  endTime: "2026-11-05T14:30:00.000Z",
  status: "accepted",
  title: "Consulta",
  eventTypeId: 11,
  attendee: { name: "Ana", email: "ana@example.com", phone: "+5511999990000" },
  clinicalReturn: false,
};

function deps(over: Partial<AgendaIaDeps> = {}): AgendaIaDeps {
  return {
    eventTypeOwner: vi.fn(async (id: number) => (id === 11 ? OWNER : 99)),
    eventTypeDuration: vi.fn(async (id: number) => (id === 11 ? 30 : null)),
    eventTypePolicy: vi.fn(async () => ({
      disableGuests: false,
      ownerEmail: "dono@example.com",
      lockable: true,
    })),
    droppedGuests: vi.fn(async () => []),
    ownerBusy: vi.fn(async () => "free" as const),
    withProfessionalLock: vi.fn(async (_ownerId, action) => action()),
    hasProfessionalConflict: vi.fn(async () => false),
    slots: vi.fn(async () => ({
      "2026-11-04": [{ time: FUTURE }, { time: "2026-11-02T10:00:00.000Z" }],
    })),
    createBooking: vi.fn(async () => ({ uid: "novo-uid-12345678" })),
    cancelBooking: vi.fn(async () => ({ success: true })),
    decideBooking: vi.fn(async ({ uid }) => ({ uid, status: "accepted" as const })),
    updateBooking: vi.fn(async () => undefined),
    markAttendance: vi.fn(async ({ noShow }) => noShow),
    bookingStates: vi.fn(async () => []),
    findBookings: vi.fn(async () => [atendido]),
    now: () => NOW,
    ...over,
  };
}

describe("agenda da IA", () => {
  const comExtras: AgendaIaBooking = {
    ...atendido,
    title: "Reunião",
    notes: "Trazer contrato",
    guests: ["bia@example.com"],
  };
  const run = (body: Record<string, unknown>, d: AgendaIaDeps) =>
    runNexusAgendaIaOp(OWNER, nexusAgendaIaInputSchema.parse({ uid: atendido.uid, ...body }), d);

  it("remarcar mantem titulo, observacoes e convidados", async () => {
    const d = deps({ findBookings: vi.fn(async () => [comExtras]) });
    await run({ op: "reschedule", start: FUTURE }, d);
    expect(d.createBooking).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Reunião", notes: "Trazer contrato", guests: ["bia@example.com"] })
    );
  });

  it("remarcar com fim personalizado confere a ocupacao e o tipo", async () => {
    const d = deps();
    const end = "2026-11-04T15:00:00.000Z";
    await run({ op: "reschedule", start: FUTURE, end }, d);
    expect(d.ownerBusy).toHaveBeenCalledWith(
      expect.objectContaining({ end: new Date(end), excludeUid: atendido.uid })
    );
    expect(d.createBooking).toHaveBeenCalledWith(expect.objectContaining({ end, relaxed: true }));
    const ocupado = deps({ ownerBusy: vi.fn(async () => "busy" as const) });
    await expect(run({ op: "reschedule", start: FUTURE, end }, ocupado)).rejects.toMatchObject({
      code: "slot_unavailable",
    });
    expect(ocupado.createBooking).not.toHaveBeenCalled();
  });

  it("editar grava so o que mudou e separa quem entra de quem sai", async () => {
    const d = deps({ findBookings: vi.fn(async () => [comExtras]) });
    await run({ op: "update", title: "Reunião", notes: "", guests: ["caio@example.com"] }, d);
    expect(d.updateBooking).toHaveBeenCalledWith({
      ownerId: OWNER,
      uid: atendido.uid,
      notes: "",
      addGuests: ["caio@example.com"],
      removeGuests: ["bia@example.com"],
    });
    expect(d.createBooking).not.toHaveBeenCalled();
  });

  it("editar le e grava sob o trava, e falha no meio vira efeito incerto", async () => {
    let locked = false;
    const d = deps({
      withProfessionalLock: vi.fn(async (_ownerId, action) => {
        locked = true;
        return action();
      }),
      findBookings: vi.fn(async () => {
        expect(locked).toBe(true);
        return [comExtras];
      }),
      updateBooking: vi.fn(async () => {
        throw Object.assign(new Error("limite"), { statusCode: 429 });
      }),
    });
    await expect(run({ op: "update", title: "Outro" }, d)).rejects.toMatchObject({
      code: "failed",
      status: 502,
    });
  });

  it("editar recusa reserva de outro dono, cancelada, clinica, titulo com chaves e corpo vazio", async () => {
    const casos: [Partial<AgendaIaBooking> | null, Record<string, unknown>, string][] = [
      [null, { title: "X" }, "not_found"],
      [{ eventTypeId: 12 }, { title: "X" }, "not_found"],
      [{ status: "cancelled" }, { title: "X" }, "not_found"],
      [{ clinicalReturn: true }, { title: "X" }, "clinical_return_requires_correlated_flow"],
      [{}, { title: "Oi {nome}" }, "title_invalid"],
      [{}, {}, "failed"],
    ];
    for (const [over, body, code] of casos) {
      const d = deps({ findBookings: vi.fn(async () => (over ? [{ ...atendido, ...over }] : [])) });
      await expect(run({ op: "update", ...body }, d)).rejects.toMatchObject({ code });
      expect(d.updateBooking).not.toHaveBeenCalled();
    }
  });

  it("horarios: devolve so os futuros e recusa tipo de outra conta", async () => {
    const d = deps();
    const input = nexusAgendaIaInputSchema.parse({
      op: "slots",
      eventTypeId: 11,
      startTime: "2026-11-03T00:00:00Z",
      endTime: "2026-11-10T00:00:00Z",
    });
    expect(await runNexusAgendaIaOp(OWNER, input, d)).toEqual({
      slots: [FUTURE],
    });
    await expect(
      runNexusAgendaIaOp(OWNER, { ...input, eventTypeId: 12 } as typeof input, d)
    ).rejects.toMatchObject({ code: "not_found", status: 404 });
    const collective = deps({ eventTypeOwner: vi.fn(async () => null) });
    await expect(runNexusAgendaIaOp(OWNER, input, collective)).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });
    expect(collective.slots).not.toHaveBeenCalled();
  });

  it("reserva: link pessoal aposentado recebe recusa definitiva", async () => {
    const d = deps({
      createBooking: vi.fn(async () => {
        throw Object.assign(new Error("event_type_not_found"), { statusCode: 404 });
      }),
    });
    await expect(
      runNexusAgendaIaOp(
        OWNER,
        nexusAgendaIaInputSchema.parse({
          op: "book",
          eventTypeId: 11,
          start: FUTURE,
          attendee: { name: "Ana", email: "ana@example.com" },
        }),
        d
      )
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
  });

  it("vínculo ativo fecha o tipo pessoal para horários e novas reservas", async () => {
    const d = deps({ personalBookingRetired: vi.fn(async () => true) });
    await expect(
      runNexusAgendaIaOp(
        OWNER,
        nexusAgendaIaInputSchema.parse({
          op: "slots",
          eventTypeId: 11,
          startTime: NOW.toISOString(),
          endTime: FUTURE,
        }),
        d
      )
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      runNexusAgendaIaOp(
        OWNER,
        nexusAgendaIaInputSchema.parse({
          op: "book",
          eventTypeId: 11,
          start: FUTURE,
          attendee: { name: "Ana", email: "ana@example.com" },
        }),
        d
      )
    ).rejects.toMatchObject({ status: 404 });
    expect(d.slots).not.toHaveBeenCalled();
    expect(d.createBooking).not.toHaveBeenCalled();
    await expect(run({ op: "reschedule", start: FUTURE }, d)).resolves.toMatchObject({
      uid: "novo-uid-12345678",
    });
  });

  it("agenda coletiva só aceita identificadores de página e serviço no caminho autenticado", async () => {
    const input = {
      op: "collective_slots",
      pageId: "6cd1c841-222e-4d5b-bbe1-5ea024509478",
      serviceId: "39852909-17cc-4857-a48e-85cffe0fedba",
      durationMinutes: 30,
      startTime: NOW.toISOString(),
      endTime: "2026-11-05T14:00:00.000Z",
    };
    expect(nexusAgendaIaInputSchema.safeParse({ ...input, eventTypeId: 11 }).success).toBe(false);
    const parsed = nexusAgendaIaInputSchema.parse(input);
    const collectiveSlots = vi.fn(async () => ({ day: [{ time: FUTURE }] }));
    const d = deps({ collectiveSlots });
    await expect(runNexusAgendaIaOp(OWNER, parsed, d)).resolves.toEqual({ slots: [FUTURE] });
    expect(collectiveSlots).toHaveBeenCalledWith(OWNER, parsed);
    expect(d.slots).not.toHaveBeenCalled();
    await expect(runNexusAgendaIaOp(OWNER, parsed, deps())).rejects.toMatchObject({ status: 503 });
  });

  it("coletivo usa a chave exata na confirmação e na releitura, sem entrar no fluxo pessoal", async () => {
    const key = {
      pageId: "6cd1c841-222e-4d5b-bbe1-5ea024509478",
      serviceId: "39852909-17cc-4857-a48e-85cffe0fedba",
      requestId: "44444444-4444-4444-8444-444444444444",
    };
    const booking = {
      uid: "novo-uid-12345678",
      organizerId: 55,
      startTime: FUTURE,
      endTime: "2026-11-04T14:30:00.000Z",
      status: "accepted",
    };
    const d = deps({
      collectiveBook: vi.fn(async () => ({ booking })),
      collectiveRead: vi.fn(async () => ({ booking })),
    });
    const write = nexusAgendaIaInputSchema.parse({
      ...key,
      op: "collective_book",
      durationMinutes: 30,
      start: FUTURE,
      attendee: { name: "Ana", phone: "+5511999990000" },
    });
    const read = nexusAgendaIaInputSchema.parse({ ...key, op: "collective_read" });
    await expect(runNexusAgendaIaOp(OWNER, write, d)).resolves.toEqual({ booking });
    await expect(runNexusAgendaIaOp(OWNER, read, d)).resolves.toEqual({ booking });
    expect(d.collectiveBook).toHaveBeenCalledWith(OWNER, write);
    expect(d.collectiveRead).toHaveBeenCalledWith(OWNER, read);
    expect(d.findBookings).not.toHaveBeenCalled();
    expect(d.createBooking).not.toHaveBeenCalled();
    expect(nexusAgendaIaInputSchema.safeParse({ ...read, organizerId: 55 }).success).toBe(false);
  });

  it("reservar: nao grava em tipo alheio nem no passado, e horario ocupado vira 409", async () => {
    const d = deps();
    const input = nexusAgendaIaInputSchema.parse({
      op: "book",
      eventTypeId: 11,
      start: FUTURE,
      attendee: { name: "Ana", email: "ana@example.com" },
    });
    await expect(
      runNexusAgendaIaOp(OWNER, { ...input, eventTypeId: 12 } as typeof input, d)
    ).rejects.toMatchObject({ status: 404 });
    const collective = deps({ eventTypeOwner: vi.fn(async () => null) });
    await expect(runNexusAgendaIaOp(OWNER, input, collective)).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });
    expect(collective.createBooking).not.toHaveBeenCalled();
    await expect(
      runNexusAgendaIaOp(OWNER, { ...input, start: "2026-11-01T10:00:00Z" } as typeof input, d)
    ).rejects.toMatchObject({ code: "slot_unavailable" });
    expect(d.createBooking).not.toHaveBeenCalled();
    expect(await runNexusAgendaIaOp(OWNER, input, d)).toEqual({
      uid: "novo-uid-12345678",
    });
    const busy = deps({
      createBooking: vi.fn(async () => {
        throw Object.assign(new Error("busy"), { statusCode: 409 });
      }),
    });
    await expect(runNexusAgendaIaOp(OWNER, input, busy)).rejects.toMatchObject({
      code: "slot_unavailable",
      status: 409,
    });
  });

  const BASE = {
    op: "book",
    eventTypeId: 11,
    start: FUTURE,
    attendee: { name: "Ana", email: "ana@example.com" },
  };
  const call = (d: AgendaIaDeps, extra: Record<string, unknown> = {}) =>
    runNexusAgendaIaOp(OWNER, nexusAgendaIaInputSchema.parse({ ...BASE, ...extra }), d);
  const sentTo = (d: AgendaIaDeps) => (d.createBooking as ReturnType<typeof vi.fn>).mock.calls[0][0];

  it("encaminha somente o status nao confirmado permitido", async () => {
    const d = deps();
    await call(d, { status: "unconfirmed" });
    expect(sentTo(d).status).toBe("unconfirmed");
    expect(nexusAgendaIaInputSchema.safeParse({ ...BASE, status: "confirmed" }).success).toBe(false);
    expect(
      nexusAgendaIaInputSchema.safeParse({ ...BASE, metadata: { nexusRequestedByOperator: "true" } }).success
    ).toBe(false);
  });

  it("reservar sem campos extras: chamada identica a de hoje e nenhuma conferencia nova", async () => {
    const d = deps();
    await call(d);
    expect(Object.keys(sentTo(d))).not.toEqual(expect.arrayContaining(["title", "end", "guests", "relaxed"]));
    expect(d.eventTypePolicy).not.toHaveBeenCalled();
    expect(d.ownerBusy).not.toHaveBeenCalled();
  });

  it("fim igual ao padrao e horario entre os livres segue o caminho de hoje (sem relaxar)", async () => {
    const d = deps();
    await call(d, { end: "2026-11-04T14:30:00.000Z", title: "Reuniao x" });
    expect(sentTo(d)).toEqual(expect.objectContaining({ title: "Reuniao x" }));
    expect(sentTo(d).relaxed).toBeUndefined();
    expect(sentTo(d).end).toBeUndefined();
    expect(d.ownerBusy).not.toHaveBeenCalled();
  });

  it("duracao diferente relaxa so o expediente: confere ocupacao sob o lock e usa o fim personalizado", async () => {
    const d = deps();
    await call(d, { end: "2026-11-04T15:15:00.000Z" });
    expect((d.hasProfessionalConflict as ReturnType<typeof vi.fn>).mock.calls[0][0].end).toEqual(
      new Date("2026-11-04T15:15:00.000Z")
    );
    expect((d.ownerBusy as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual(
      expect.objectContaining({ ownerId: OWNER, eventTypeId: 11, end: new Date("2026-11-04T15:15:00.000Z") })
    );
    expect(sentTo(d)).toEqual(expect.objectContaining({ end: "2026-11-04T15:15:00.000Z", relaxed: true }));
  });

  it("horario fora dos livres com a mesma duracao tambem relaxa", async () => {
    const d = deps();
    await call(d, { start: "2026-11-04T23:00:00.000Z", end: "2026-11-04T23:30:00.000Z" });
    expect(sentTo(d)).toEqual(expect.objectContaining({ relaxed: true, end: "2026-11-04T23:30:00.000Z" }));
  });

  it("relaxado: reserva do dono, agenda externa, ausencia e retencao recusam; falha de agenda externa recusa", async () => {
    const extra = { end: "2026-11-04T15:15:00.000Z" };
    const busy = deps({ ownerBusy: vi.fn(async () => "busy" as const) });
    await expect(call(busy, extra)).rejects.toMatchObject({ code: "slot_unavailable", status: 409 });
    const ooo = deps({ ownerBusy: vi.fn(async () => "out_of_office" as const) });
    await expect(call(ooo, extra)).rejects.toMatchObject({ code: "owner_unavailable", status: 409 });
    const hold = deps({ hasProfessionalConflict: vi.fn(async () => true) });
    await expect(call(hold, extra)).rejects.toMatchObject({ code: "slot_unavailable", status: 409 });
    expect(hold.ownerBusy).not.toHaveBeenCalled();
    const down = deps({
      ownerBusy: vi.fn(async () => {
        throw new Error("google fora do ar");
      }),
    });
    await expect(call(down, extra)).rejects.toMatchObject({ code: "calendar_unavailable", status: 503 });
    for (const d of [busy, ooo, hold, down]) expect(d.createBooking).not.toHaveBeenCalled();
  });

  it("relaxado so vale em tipo individual mapeado (o que tem o lock): outro tipo recusa", async () => {
    const d = deps({
      eventTypePolicy: vi.fn(async () => ({ disableGuests: false, ownerEmail: null, lockable: false })),
    });
    await expect(call(d, { end: "2026-11-04T15:15:00.000Z" })).rejects.toMatchObject({
      code: "custom_time_unsupported",
    });
    expect(d.createBooking).not.toHaveBeenCalled();
  });

  it("duas reservas simultaneas no mesmo horario: a segunda ve a primeira porque as duas passam pelo lock", async () => {
    const taken: Array<[number, number]> = [];
    let chain: Promise<unknown> = Promise.resolve();
    const d = deps({
      withProfessionalLock: vi.fn((_o, action) => {
        const run = chain.then(action);
        chain = run.catch(() => undefined);
        return run;
      }) as AgendaIaDeps["withProfessionalLock"],
      hasProfessionalConflict: vi.fn(async ({ start, end }) =>
        taken.some(([s, e]) => start.getTime() < e && end.getTime() > s)
      ),
      createBooking: vi.fn(async (i) => {
        taken.push([Date.parse(i.start), Date.parse(i.end ?? i.start) || 0]);
        return { uid: "uid-simultanea-1" };
      }),
    });
    const results = await Promise.allSettled([
      call(d, { end: "2026-11-04T15:15:00.000Z" }),
      call(d, { end: "2026-11-04T15:15:00.000Z" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("remarcar reserva de 90 min num tipo de 30 mantem os 90 e confere a ocupacao igual a reserva", async () => {
    const longa = { ...atendido, endTime: "2026-11-05T15:30:00.000Z", customLength: true };
    const d = deps({ findBookings: vi.fn(async () => [longa]) });
    await runNexusAgendaIaOp(
      OWNER,
      nexusAgendaIaInputSchema.parse({ op: "reschedule", uid: atendido.uid, start: FUTURE }),
      d
    );
    expect(sentTo(d)).toEqual(
      expect.objectContaining({ end: "2026-11-04T15:30:00.000Z", relaxed: true, rescheduleUid: atendido.uid })
    );
    expect((d.ownerBusy as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual(
      expect.objectContaining({ excludeUid: atendido.uid })
    );
    const padrao = deps();
    await runNexusAgendaIaOp(
      OWNER,
      nexusAgendaIaInputSchema.parse({ op: "reschedule", uid: atendido.uid, start: FUTURE }),
      padrao
    );
    expect(sentTo(padrao).relaxed).toBeUndefined();
    expect(padrao.ownerBusy).not.toHaveBeenCalled();
  });

  it("remarcar SEM marca de horario personalizado segue o padrao do tipo, mapeado ou nao, com duracao diferente na reserva antiga", async () => {
    const antiga = { ...atendido, endTime: "2026-11-05T15:00:00.000Z" }; // 60 min num tipo de 30, sem marca
    for (const lockable of [true, false]) {
      const d = deps({
        findBookings: vi.fn(async () => [antiga]),
        eventTypePolicy: vi.fn(async () => ({
          disableGuests: false,
          ownerEmail: "dono@example.com",
          lockable,
        })),
      });
      await runNexusAgendaIaOp(
        OWNER,
        nexusAgendaIaInputSchema.parse({ op: "reschedule", uid: atendido.uid, start: FUTURE }),
        d
      );
      expect(sentTo(d).relaxed).toBeUndefined();
      expect(sentTo(d).end).toBeUndefined();
      expect(d.ownerBusy).not.toHaveBeenCalled();
    }
    // tipo com varias duracoes: o servico devolve a padrao e a reserva antiga de outra duracao tambem remarca como hoje
    const multi = deps({
      findBookings: vi.fn(async () => [{ ...atendido, endTime: "2026-11-05T14:45:00.000Z" }]),
    });
    await runNexusAgendaIaOp(
      OWNER,
      nexusAgendaIaInputSchema.parse({ op: "reschedule", uid: atendido.uid, start: FUTURE }),
      multi
    );
    expect(sentTo(multi).relaxed).toBeUndefined();
  });

  it("remarcar COM marca: tipo nao mapeado recusa e a duracao personalizada sobrevive a duas remarcacoes", async () => {
    const marcada = { ...atendido, endTime: "2026-11-05T15:00:00.000Z", customLength: true };
    const naoMapeado = deps({
      findBookings: vi.fn(async () => [marcada]),
      eventTypePolicy: vi.fn(async () => ({ disableGuests: false, ownerEmail: null, lockable: false })),
    });
    await expect(
      runNexusAgendaIaOp(
        OWNER,
        nexusAgendaIaInputSchema.parse({ op: "reschedule", uid: atendido.uid, start: FUTURE }),
        naoMapeado
      )
    ).rejects.toMatchObject({ code: "custom_time_unsupported", status: 409 });
    // 1a remarcacao: o servidor reenvia a marca (relaxed), que e o que grava o metadata da reserva nova
    let atual = marcada;
    const d = deps({
      findBookings: vi.fn(async () => [atual]),
      createBooking: vi.fn(async (i) => {
        const end = i.end ?? new Date(Date.parse(i.start) + 30 * 60_000).toISOString();
        atual = {
          ...atendido,
          uid: "novo-uid-12345678",
          startTime: i.start,
          endTime: end,
          customLength: i.relaxed === true,
        };
        return { uid: atual.uid };
      }),
    });
    for (const start of [FUTURE, "2026-11-04T16:00:00.000Z"]) {
      await runNexusAgendaIaOp(
        OWNER,
        nexusAgendaIaInputSchema.parse({ op: "reschedule", uid: atual.uid, start }),
        d
      );
    }
    expect(Date.parse(atual.endTime) - Date.parse(atual.startTime)).toBe(60 * 60_000);
    expect(atual.customLength).toBe(true);
  });

  it("a marca de horario personalizado nao e aceita no corpo do pedido", () => {
    expect(
      nexusAgendaIaInputSchema.safeParse({ ...BASE, metadata: { nexusCustomEnd: "true" } }).success
    ).toBe(false);
    expect(
      nexusAgendaIaInputSchema.safeParse({ ...BASE, customLength: true, nexusCustomEnd: true }).success
    ).toBe(false);
  });

  it("titulo com separador de linha ou paragrafo (U+2028, U+2029, U+0085) recusa", async () => {
    for (const ch of ["\u2028", "\u2029", "\u0085"]) {
      await expect(call(deps(), { title: `Reuniao${ch}x` })).rejects.toMatchObject({
        code: "title_invalid",
        status: 400,
      });
    }
  });

  it("convidados: tipo sem convidados, sem e-mail do participante, repetido (com +etiqueta), igual ao principal ou ao dono recusam", async () => {
    const off = deps({
      eventTypePolicy: vi.fn(async () => ({ disableGuests: true, ownerEmail: null, lockable: true })),
    });
    await expect(call(off, { guests: ["b@example.com"] })).rejects.toMatchObject({ code: "guests_disabled" });
    const semEmail = deps();
    await expect(
      runNexusAgendaIaOp(
        OWNER,
        nexusAgendaIaInputSchema.parse({
          ...BASE,
          attendee: { name: "Ana", phone: "+5511999990000" },
          guests: ["b@example.com"],
        }),
        semEmail
      )
    ).rejects.toMatchObject({ code: "guests_need_attendee_email", status: 400 });
    for (const guests of [
      ["a@example.com", "A+x@example.com"],
      ["ana+z@example.com"],
      ["DONO@example.com"],
    ]) {
      const d = deps();
      await expect(call(d, { guests })).rejects.toMatchObject({ code: "guests_invalid", status: 400 });
      expect(d.createBooking).not.toHaveBeenCalled();
    }
  });

  it("convidado que o servico de reserva descartaria nao some em silencio: recusa antes de gravar", async () => {
    const d = deps({ droppedGuests: vi.fn(async () => ["b@example.com"]) });
    await expect(call(d, { guests: ["b@example.com"] })).rejects.toMatchObject({
      code: "guests_not_included",
      status: 422,
    });
    expect(d.createBooking).not.toHaveBeenCalled();
    const ok = deps();
    await call(ok, { guests: ["Bia@example.com", "caio@example.com"] });
    expect(sentTo(ok).guests).toEqual(["Bia@example.com", "caio@example.com"]);
  });

  it("fim invalido ou acima de 24 h recusa antes de gravar; limites do formato nem passam pelo esquema", async () => {
    for (const extra of [
      { end: FUTURE },
      { end: "2026-11-04T13:00:00.000Z" },
      { end: "2026-11-05T14:01:00.000Z" },
      { end: "2026-11-04T14:30:30.000Z" },
    ]) {
      const d = deps();
      await expect(call(d, extra)).rejects.toMatchObject({ code: "failed", status: 400 });
      expect(d.createBooking).not.toHaveBeenCalled();
    }
    for (const extra of [
      { guests: Array.from({ length: 11 }, (_, i) => `g${i}@example.com`) },
      { guests: ["nao-e-email"] },
      { title: "  " },
      { title: "x".repeat(201) },
    ]) {
      expect(nexusAgendaIaInputSchema.safeParse({ ...BASE, ...extra }).success).toBe(false);
    }
    expect(
      nexusAgendaIaInputSchema.safeParse({
        ...BASE,
        end: "2026-11-05T14:00:00.000Z",
        guests: Array.from({ length: 10 }, (_, i) => `g${i}@example.com`),
      }).success
    ).toBe(true);
  });

  it("titulo com quebra de linha, controle ou chaves nao grava (nada some em silencio)", async () => {
    for (const title of ["linha1\nlinha2", "a\rb", "tab\tx", "Oi {{contact.name}}", "x}"]) {
      const d = deps();
      await expect(call(d, { title })).rejects.toMatchObject({ code: "title_invalid", status: 400 });
      expect(d.createBooking).not.toHaveBeenCalled();
    }
  });

  it("as marcas internas do servico de reserva nao entram pelo corpo: campo desconhecido e recusado", () => {
    for (const extra of [
      { skipAvailabilityCheck: true },
      { allowCustomLength: true },
      { relaxed: true },
      { customTitle: "x" },
    ]) {
      expect(nexusAgendaIaInputSchema.safeParse({ ...BASE, ...extra }).success).toBe(false);
    }
  });

  it("motivos do servico de reserva saem com codigo proprio; o resto segue como horario indisponivel", async () => {
    const cases: Array<[string, number, string]> = [
      ["booking_time_out_of_bounds_error", 400, "time_out_of_bounds"],
      ["Invalid event length", 400, "invalid_duration"],
      ["outra coisa", 400, "slot_unavailable"],
    ];
    for (const [message, statusCode, code] of cases) {
      const d = deps({
        createBooking: vi.fn(async () => {
          throw Object.assign(new Error(message), { statusCode });
        }),
      });
      await expect(call(d)).rejects.toMatchObject({ code });
    }
  });

  it("reserva sem uid de volta nao conta como confirmada", async () => {
    const d = deps({ createBooking: vi.fn(async () => ({ uid: null })) });
    const input = nexusAgendaIaInputSchema.parse({
      op: "book",
      eventTypeId: 11,
      start: FUTURE,
      attendee: { name: "Ana", email: "ana@example.com" },
    });
    await expect(runNexusAgendaIaOp(OWNER, input, d)).rejects.toMatchObject({
      code: "failed",
      status: 502,
    });
  });

  it("reserva e remarcacao comuns recusam conflito compartilhado sob o lock do profissional", async () => {
    const conflict = deps({ hasProfessionalConflict: vi.fn(async () => true) });
    const book = nexusAgendaIaInputSchema.parse({
      op: "book",
      eventTypeId: 11,
      start: FUTURE,
      attendee: { name: "Ana", email: "ana@example.com" },
    });
    await expect(runNexusAgendaIaOp(OWNER, book, conflict)).rejects.toMatchObject({
      code: "slot_unavailable",
      status: 409,
    });
    const reschedule = nexusAgendaIaInputSchema.parse({ op: "reschedule", uid: atendido.uid, start: FUTURE });
    await expect(runNexusAgendaIaOp(OWNER, reschedule, conflict)).rejects.toMatchObject({
      code: "slot_unavailable",
      status: 409,
    });
    expect(conflict.withProfessionalLock).toHaveBeenCalledTimes(2);
    expect(conflict.hasProfessionalConflict).toHaveBeenLastCalledWith(
      expect.objectContaining({ ownerId: OWNER, excludeUid: atendido.uid })
    );
    expect(conflict.createBooking).not.toHaveBeenCalled();
  });

  it("remarcar: reaproveita o participante da reserva e manda o uid antigo", async () => {
    const d = deps();
    const input = nexusAgendaIaInputSchema.parse({
      op: "reschedule",
      uid: atendido.uid,
      start: FUTURE,
    });
    expect(await runNexusAgendaIaOp(OWNER, input, d)).toEqual({
      uid: "novo-uid-12345678",
    });
    expect(d.createBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        eventTypeId: 11,
        email: "ana@example.com",
        rescheduleUid: atendido.uid,
        ownerId: OWNER,
      })
    );
    const none = deps({ findBookings: vi.fn(async () => []) });
    await expect(runNexusAgendaIaOp(OWNER, input, none)).rejects.toMatchObject({
      status: 404,
    });
    expect(none.createBooking).not.toHaveBeenCalled();
    const clinical = deps({ findBookings: vi.fn(async () => [{ ...atendido, clinicalReturn: true }]) });
    await expect(runNexusAgendaIaOp(OWNER, input, clinical)).rejects.toMatchObject({
      code: "clinical_return_requires_correlated_flow",
      status: 409,
    });
    expect(clinical.createBooking).not.toHaveBeenCalled();
  });

  it("presenca: so reserva do dono que ja comecou, e gravacao nao confirmada nao vira sucesso", async () => {
    const input = nexusAgendaIaInputSchema.parse({ op: "attendance", uid: atendido.uid, noShow: true });
    const begun = { ...atendido, startTime: "2026-11-03T11:00:00.000Z" };
    const d = deps({ findBookings: vi.fn(async () => [begun]) });
    expect(await runNexusAgendaIaOp(OWNER, input, d)).toEqual({ uid: atendido.uid, noShow: true });
    expect(d.markAttendance).toHaveBeenCalledWith({
      ownerId: OWNER,
      eventTypeId: atendido.eventTypeId,
      uid: atendido.uid,
      email: "ana@example.com",
      noShow: true,
    });
    await expect(
      runNexusAgendaIaOp(OWNER, input, deps({ findBookings: vi.fn(async () => []) }))
    ).rejects.toMatchObject({ status: 404 });
    const future = deps();
    await expect(runNexusAgendaIaOp(OWNER, input, future)).rejects.toMatchObject({ status: 400 });
    expect(future.markAttendance).not.toHaveBeenCalled();
    const clinical = deps({ findBookings: vi.fn(async () => [{ ...begun, clinicalReturn: true }]) });
    await expect(runNexusAgendaIaOp(OWNER, input, clinical)).rejects.toMatchObject({ status: 409 });
    expect(clinical.markAttendance).not.toHaveBeenCalled();
    const lost = deps({ findBookings: vi.fn(async () => [begun]), markAttendance: vi.fn(async () => null) });
    await expect(runNexusAgendaIaOp(OWNER, input, lost)).rejects.toMatchObject({ status: 502 });
  });

  it("cancelar: so reserva do dono, e falha do motor nao vira sucesso", async () => {
    const input = nexusAgendaIaInputSchema.parse({
      op: "cancel",
      uid: atendido.uid,
    });
    const none = deps({ findBookings: vi.fn(async () => []) });
    await expect(runNexusAgendaIaOp(OWNER, input, none)).rejects.toBeInstanceOf(NexusAgendaIaError);
    expect(none.cancelBooking).not.toHaveBeenCalled();
    const d = deps();
    expect(await runNexusAgendaIaOp(OWNER, input, d)).toEqual({
      uid: atendido.uid,
      status: "cancelled",
    });
    const fail = deps({
      cancelBooking: vi.fn(async () => ({ success: false })),
    });
    await expect(runNexusAgendaIaOp(OWNER, input, fail)).rejects.toMatchObject({
      status: 502,
    });
    const clinical = deps({ findBookings: vi.fn(async () => [{ ...atendido, clinicalReturn: true }]) });
    await expect(runNexusAgendaIaOp(OWNER, input, clinical)).rejects.toMatchObject({
      code: "clinical_return_requires_correlated_flow",
      status: 409,
    });
    expect(clinical.cancelBooking).not.toHaveBeenCalled();
  });

  it("entrada: listar exige e-mail ou telefone e campo extra e recusado", async () => {
    const bare = nexusAgendaIaInputSchema.parse({ op: "list" });
    await expect(runNexusAgendaIaOp(OWNER, bare, deps())).rejects.toMatchObject({ status: 400 });
    expect(
      nexusAgendaIaInputSchema.safeParse({
        op: "list",
        phone: "+5511999990000",
      }).success
    ).toBe(true);
    expect(
      nexusAgendaIaInputSchema.safeParse({
        op: "cancel",
        uid: "abcdefgh12345678",
        userId: 1,
      }).success
    ).toBe(false);
  });

  it("participante so com telefone: entra endereco invalido e o e-mail do motor fica desligado", async () => {
    const d = deps();
    const input = nexusAgendaIaInputSchema.parse({
      op: "book",
      eventTypeId: 11,
      start: FUTURE,
      attendee: { name: "Ana", phone: "+5511999990000" },
    });
    await runNexusAgendaIaOp(OWNER, input, d);
    expect(d.createBooking).toHaveBeenCalledWith(
      expect.objectContaining({ email: "5511999990000@sem-email.invalid", noEmail: true })
    );
    expect(
      nexusAgendaIaInputSchema.safeParse({
        op: "book",
        eventTypeId: 11,
        start: FUTURE,
        attendee: { name: "Ana" },
      }).success
    ).toBe(false);
  });
});
