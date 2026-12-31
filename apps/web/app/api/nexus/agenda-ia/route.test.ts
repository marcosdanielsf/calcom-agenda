// @vitest-environment node
// Atualizado: 2026-12-02 15:16 BRT. Contrato HTTP real do retorno clínico correlacionado.

import type { ClinicalReturnBooking, ClinicalReturnDeps } from "@lib/nexus-sso/clinicalReturn";
import { TRPCError } from "@trpc/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  claims: {
    sub: "nexus-user-1",
    email: "doctor@example.test",
    name: "Doctor",
    jti: "jti-1",
    exp: Math.floor(Date.now() / 1000) + 30,
    tenantId: "tenant-1",
    workspaceKey: "location-1",
  } as Record<string, unknown>,
  clinicalDeps: null as ClinicalReturnDeps | null,
  agendaDeps: vi.fn(),
  commonDeps: vi.fn(),
  decideBooking: vi.fn(),
  consumeJti: vi.fn(),
}));

vi.mock("@calcom/lib/checkRateLimitAndThrowError", () => ({ checkRateLimitAndThrowError: vi.fn() }));
vi.mock("@calcom/lib/logger", () => ({
  default: { getSubLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }) },
}));
vi.mock("@calcom/lib/nexus-booking/server", () => ({ usesNexusBooking: () => false }));
vi.mock("@lib/nexus-sso/agendaIaDeps", () => ({
  createAgendaIaDeps: mocks.agendaDeps,
  createCommonAppointmentDeps: mocks.commonDeps,
  createClinicalReturnDeps: () => mocks.clinicalDeps,
}));
vi.mock("@lib/nexus-sso/provision", () => ({
  consumeJti: mocks.consumeJti,
  resolveNexusUser: vi.fn(async () => ({ id: 71 })),
  NexusSsoEmailConflictError: class NexusSsoEmailConflictError extends Error {},
  NexusSsoJtiReusedError: class NexusSsoJtiReusedError extends Error {},
}));
vi.mock("@lib/nexus-sso/verifyToken", () => ({ importNexusPublicKey: vi.fn(async () => ({})) }));
vi.mock("@lib/nexus-sso/eventTypes", () => ({
  verifyNexusEventTypesToken: vi.fn(async () => mocks.claims),
}));

import { POST } from "./route";

const START = "2026-12-10T13:00:00.000Z";
const END = "2026-12-10T13:30:00.000Z";

function deps(): ClinicalReturnDeps {
  let metadata: Record<string, string> | null = null;
  const persisted = (): ClinicalReturnBooking => ({
    uid: "booking-uid-12345678",
    startTime: START,
    endTime: END,
    createdAt: "2026-12-02T12:00:00.000Z",
    eventTypeId: 11,
    status: "accepted",
    metadata,
  });
  return {
    resolveEventType: vi.fn(async () => ({ id: 11, lengthMinutes: 30 })),
    slots: vi.fn(async () => [START]),
    withClinicalReturnLock: vi.fn(async (_input, action) => action()),
    findByRequest: vi.fn(async () => null),
    findLatest: vi.fn(async () => null),
    findByUid: vi.fn(async () => persisted()),
    hasProfessionalConflict: vi.fn(async () => false),
    createBooking: vi.fn(async (input) => {
      metadata = input.metadata;
      return { uid: persisted().uid };
    }),
    now: () => new Date("2026-12-02T12:00:00.000Z"),
  };
}

function input(extra: Record<string, unknown> = {}) {
  return {
    op: "book_clinical_return",
    correlationId: "ret_01KB6Q3X9Y0ABCDEF123456789",
    requestId: "req_01KB6Q49E50ABCDEF123456789",
    start: START,
    timeZone: "America/Sao_Paulo",
    binding: {
      serviceRef: "service-return",
      practitionerRef: "practitioner-ana",
      durationMinutes: 30,
      authorizedDate: "2026-12-10",
      attendee: { name: "Ana", email: "ana@example.test" },
    },
    ...extra,
  };
}

async function call(body: unknown) {
  return POST(
    new NextRequest("https://agenda.socialfy.me/api/nexus/agenda-ia", {
      method: "POST",
      headers: { authorization: "Bearer signed", "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  mocks.consumeJti.mockClear();
  mocks.agendaDeps.mockReset().mockReturnValue({ decideBooking: mocks.decideBooking });
  mocks.decideBooking.mockReset().mockResolvedValue({ uid: "booking-uid-12345678", status: "accepted" });
  vi.stubEnv("NEXUS_AGENDA_SSO_PUBLIC_KEY", "public-key");
  mocks.clinicalDeps = deps();
  mocks.claims = {
    sub: "nexus-user-1",
    email: "doctor@example.test",
    name: "Doctor",
    jti: crypto.randomUUID(),
    exp: Math.floor(Date.now() / 1000) + 30,
    tenantId: "tenant-1",
    workspaceKey: "location-1",
  };
});

describe("agenda slots", () => {
  const { binding, correlationId, timeZone } = input();
  const personal = { op: "slots", eventTypeId: 11, startTime: START, endTime: END, timeZone };
  const { serviceRef, practitionerRef, durationMinutes, authorizedDate: date } = binding;

  it.each([
    personal,
    { op: "clinical_return_slots", correlationId, date, timeZone, binding },
    {
      op: "appointment_slots",
      date,
      timeZone,
      binding: { serviceRef, practitionerRef, durationMinutes, authorizedDate: date },
    },
  ])("devolve 404 para calendário indisponível em $op", async (body) => {
    const slots = vi.fn().mockRejectedValue(new TRPCError({ code: "NOT_FOUND" }));
    mocks.agendaDeps.mockReturnValue({ eventTypeOwner: async () => 71, slots });
    mocks.clinicalDeps = { ...deps(), slots };
    mocks.commonDeps.mockReturnValue(mocks.clinicalDeps);
    const response = await call(body);
    expect(slots).toHaveBeenCalledOnce();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "not_found" });
  });

  it("preserva falhas inesperadas", async () => {
    const slots = vi.fn().mockRejectedValue(new TRPCError({ code: "INTERNAL_SERVER_ERROR" }));
    mocks.agendaDeps.mockReturnValue({ eventTypeOwner: async () => 71, slots });
    expect((await call(personal)).status).toBe(500);
  });
});

describe("POST /api/nexus/agenda-ia, decisão do operador", () => {
  it("relê só os identificadores solicitados, com proprietário e subconta verificados", async () => {
    const request = { op: "booking_state", uids: ["appointment-1", "appointment-1"] };
    expect((await call(request)).status).toBe(401);
    mocks.claims.sub = "nexus-user-1:location-1";
    expect((await call({ ...request, ownerId: 99 })).status).toBe(400);
    expect((await call({ ...request, uids: [] })).status).toBe(400);
    expect((await call({ ...request, uids: Array(51).fill("appointment-1") })).status).toBe(400);
    expect(mocks.consumeJti).not.toHaveBeenCalled();
    const bookingStates = vi.fn().mockResolvedValue([]);
    mocks.agendaDeps.mockReturnValue({ bookingStates });
    const response = await call(request);
    expect(response.status).toBe(200);
    expect(bookingStates).toHaveBeenCalledWith(71, ["appointment-1"]);
    await expect(response.json()).resolves.toEqual({ bookings: [] });
  });

  const body = { op: "decide", uid: "booking-uid-12345678", decision: "confirm" };

  it("resolve proprietário e subconta dos claims verificados", async () => {
    mocks.claims.sub = "nexus-user-1:location-1";
    const response = await call(body);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ uid: body.uid, status: "accepted" });
    expect(mocks.agendaDeps).toHaveBeenCalledWith({ tenantId: "tenant-1", workspaceKey: "location-1" });
    expect(mocks.decideBooking).toHaveBeenCalledWith(
      expect.objectContaining({ ownerId: 71, uid: body.uid, decision: "confirm" })
    );
  });

  it("rejeita subconta inconsistente antes do JTI e não aceita proprietário no corpo", async () => {
    expect((await call(body)).status).toBe(401);
    expect((await call({ ...body, ownerId: 7 })).status).toBe(400);
    expect(mocks.consumeJti).not.toHaveBeenCalled();
    expect(mocks.decideBooking).not.toHaveBeenCalled();
  });
});

afterEach(() => vi.unstubAllEnvs());

describe("POST /api/nexus/agenda-ia, retorno clínico", () => {
  it("executa o contrato real e devolve o recibo persistido", async () => {
    const response = await call(input());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      uid: "booking-uid-12345678",
      operation: "booked",
      status: "accepted",
      replayed: false,
      start: START,
      end: END,
    });
    expect(mocks.clinicalDeps?.createBooking).toHaveBeenCalledTimes(1);
  });

  it("mapeia conflito do domínio sem transformar em erro genérico", async () => {
    if (!mocks.clinicalDeps) throw new Error("deps ausentes");
    mocks.clinicalDeps.hasProfessionalConflict = vi.fn(async () => true);
    const response = await call(input());
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: "slot_unavailable" });
  });

  it("recusa contrato extra e token sem escopo antes da escrita", async () => {
    const invalid = await call(input({ patientId: "PAT-1" }));
    expect(invalid.status).toBe(400);
    expect(mocks.clinicalDeps?.createBooking).not.toHaveBeenCalled();

    mocks.claims = { ...mocks.claims, workspaceKey: undefined };
    const unscoped = await call(input());
    expect(unscoped.status).toBe(401);
    expect(mocks.clinicalDeps?.createBooking).not.toHaveBeenCalled();
  });
});
