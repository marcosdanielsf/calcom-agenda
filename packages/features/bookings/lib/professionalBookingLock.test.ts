// Atualizado: 2026-12-06 05:59 BRT.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clinicalMappedIndividualOwner,
  hasProfessionalBookingConflict,
  professionalBookingLockKey,
  withClinicalMappedProfessionalLock,
  withProfessionalBookingLock,
} from "./professionalBookingLock";

const mockQuery = vi.fn();
const mockFindBookings = vi.fn();
const mockFindEventType = vi.fn();
const mockTransaction = vi.fn(async (action: (tx: { $queryRaw: typeof mockQuery }) => Promise<unknown>) =>
  action({ $queryRaw: mockQuery })
);

vi.mock("@calcom/prisma", () => ({
  default: {
    $transaction: (...args: Parameters<typeof mockTransaction>) => mockTransaction(...args),
    booking: { findMany: (input: unknown) => mockFindBookings(input) },
    eventType: { findUnique: (input: unknown) => mockFindEventType(input) },
  },
}));

describe("professionalBookingLock", () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue(undefined);
    mockFindBookings.mockReset();
    mockFindBookings.mockResolvedValue([]);
    mockFindEventType.mockReset();
    mockTransaction.mockReset();
    mockTransaction.mockImplementation(
      async (action: (tx: { $queryRaw: typeof mockQuery }) => Promise<unknown>) =>
        action({ $queryRaw: mockQuery })
    );
  });

  it("a porta pública e a clínica serializam pela mesma trava do dono", async () => {
    mockFindEventType.mockResolvedValue({
      userId: 42,
      teamId: null,
      schedulingType: null,
      seatsPerTimeSlot: null,
      metadata: { nexusServiceId: "consulta" },
    });
    let tail = Promise.resolve();
    mockTransaction.mockImplementation(async (action) => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await action({ $queryRaw: mockQuery });
      } finally {
        release();
      }
    });
    let active = 0;
    let maxActive = 0;
    const action = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    };

    await Promise.all([
      withProfessionalBookingLock(42, action),
      withClinicalMappedProfessionalLock(7, action),
    ]);

    expect(maxActive).toBe(1);
    expect(mockTransaction).toHaveBeenCalledTimes(2);
  });

  it("não aplica a trava clínica a equipe, round robin, assentos ou evento sem mapeamento", async () => {
    const base = {
      userId: 42,
      teamId: null,
      schedulingType: null,
      seatsPerTimeSlot: null,
      metadata: { nexusServiceId: "consulta" },
    };
    expect(clinicalMappedIndividualOwner(base)).toBe(42);
    for (const eventType of [
      { ...base, teamId: 9 },
      { ...base, schedulingType: "ROUND_ROBIN" },
      { ...base, seatsPerTimeSlot: 1 },
      { ...base, metadata: {} },
    ]) {
      mockFindEventType.mockResolvedValueOnce(eventType);
      const action = vi.fn(async () => "untouched");
      await expect(withClinicalMappedProfessionalLock(7, action)).resolves.toBe("untouched");
      expect(action).toHaveBeenCalledOnce();
    }
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("usa a mesma chave estável durante toda a ação", async () => {
    const action = vi.fn(async () => "created");
    await expect(withProfessionalBookingLock(42, action)).resolves.toBe("created");
    expect(professionalBookingLockKey(42)).toBe("nexus-agenda-professional:42");
    expect(mockQuery.mock.calls[0][1]).toBe("nexus-agenda-professional:42");
    expect(action).toHaveBeenCalledOnce();
  });

  it("considera accepted e pending sobrepostos em qualquer tipo pessoal do profissional", async () => {
    const start = new Date("2026-12-20T15:00:00.000Z");
    const end = new Date("2026-12-20T15:30:00.000Z");
    mockFindBookings.mockResolvedValue([
      { status: "PENDING", createdAt: new Date(), metadata: null, startTime: start, endTime: end },
    ]);
    await expect(
      hasProfessionalBookingConflict({ ownerId: 42, start, end, excludeUid: "old-booking" })
    ).resolves.toBe(true);
    expect(mockFindBookings).toHaveBeenCalledWith({
      where: {
        userId: 42,
        status: { in: ["ACCEPTED", "PENDING"] },
        startTime: { lt: new Date("2026-12-21T15:30:00.000Z") },
        endTime: { gt: new Date("2026-12-19T15:00:00.000Z") },
        uid: { not: "old-booking" },
      },
      select: {
        status: true,
        createdAt: true,
        metadata: true,
        startTime: true,
        endTime: true,
        eventType: { select: { beforeEventBuffer: true, afterEventBuffer: true } },
      },
    });
  });

  it("libera hold Pix vencido sem ignorar pending nativo", async () => {
    const start = new Date("2026-12-20T15:00:00.000Z");
    const end = new Date("2026-12-20T15:30:00.000Z");
    mockFindBookings.mockResolvedValueOnce([
      {
        status: "PENDING",
        startTime: start,
        endTime: end,
        createdAt: new Date("2026-12-20T14:00:00.000Z"),
        metadata: { requiresBookingPayment: true, nexusPaymentExpiresAt: "2020-01-01T00:00:00.000Z" },
      },
    ]);
    await expect(hasProfessionalBookingConflict({ ownerId: 42, start, end })).resolves.toBe(false);

    mockFindBookings.mockResolvedValueOnce([
      {
        status: "PENDING",
        createdAt: new Date("2026-12-20T14:00:00.000Z"),
        metadata: null,
        startTime: start,
        endTime: end,
      },
    ]);
    await expect(hasProfessionalBookingConflict({ ownerId: 42, start, end })).resolves.toBe(true);
  });

  it("aplica o filtro de verdade: sobreposicao parcial conflita, encostar no limite nao, hold Pix ainda valido conflita", async () => {
    type Row = {
      uid: string;
      userId: number;
      status: string;
      startTime: Date;
      endTime: Date;
      createdAt: Date;
      metadata: Record<string, unknown> | null;
      eventType?: { beforeEventBuffer: number; afterEventBuffer: number };
    };
    const at = (hhmm: string) => new Date(`2026-12-20T${hhmm}:00.000Z`);
    const row = (over: Partial<Row>): Row => ({
      uid: "b1",
      userId: 42,
      status: "ACCEPTED",
      startTime: at("15:00"),
      endTime: at("16:00"),
      createdAt: new Date(),
      metadata: null,
      ...over,
    });
    let table: Row[] = [];
    // Avalia o `where` recebido contra as linhas, como o banco faria (lt/gt estritos).
    mockFindBookings.mockImplementation(async (input: { where: Record<string, any> }) => {
      const w = input.where;
      return table.filter(
        (r) =>
          r.userId === w.userId &&
          w.status.in.includes(r.status) &&
          r.startTime < w.startTime.lt &&
          r.endTime > w.endTime.gt &&
          (!w.uid || r.uid !== w.uid.not)
      );
    });
    const conflict = (start: string, end: string, excludeUid?: string) =>
      hasProfessionalBookingConflict({ ownerId: 42, start: at(start), end: at(end), excludeUid });

    table = [row({})];
    expect(await conflict("15:30", "16:30")).toBe(true);
    expect(await conflict("14:30", "15:30")).toBe(true);
    expect(await conflict("16:00", "17:00")).toBe(false);
    expect(await conflict("14:00", "15:00")).toBe(false);
    expect(await conflict("15:30", "16:30", "b1")).toBe(false);

    table = [row({ metadata: { nexusProcessing: "15:30" } })];
    expect(await conflict("15:15", "15:45")).toBe(false);
    expect(await conflict("15:14", "15:45")).toBe(true);
    expect(await conflict("15:15", "15:46")).toBe(true);

    mockFindEventType.mockResolvedValue({ beforeEventBuffer: 5, afterEventBuffer: 10 });
    table = [
      row({
        metadata: { nexusProcessing: "15:30" },
        eventType: { beforeEventBuffer: 7, afterEventBuffer: 8 },
      }),
    ];
    const withBuffers = (start: string, end: string) =>
      hasProfessionalBookingConflict({ ownerId: 42, eventTypeId: 7, start: at(start), end: at(end) });
    expect(await withBuffers("15:20", "15:35")).toBe(false);
    expect(await withBuffers("15:19", "15:35")).toBe(true);
    expect(await withBuffers("15:20", "15:36")).toBe(true);
    expect(await withBuffers("14:00", "14:43")).toBe(false);
    expect(await withBuffers("14:00", "14:44")).toBe(true);
    expect(await withBuffers("16:13", "16:30")).toBe(false);
    expect(await withBuffers("16:12", "16:30")).toBe(true);

    const pixFuture = new Date(Date.now() + 10 * 60_000).toISOString();
    const pixPast = new Date(Date.now() - 10 * 60_000).toISOString();
    table = [
      row({
        status: "PENDING",
        metadata: { requiresBookingPayment: true, nexusPaymentExpiresAt: pixFuture },
      }),
    ];
    expect(await conflict("15:30", "16:30")).toBe(true);
    table = [
      row({ status: "PENDING", metadata: { requiresBookingPayment: true, nexusPaymentExpiresAt: pixPast } }),
    ];
    expect(await conflict("15:30", "16:30")).toBe(false);
  });
});
