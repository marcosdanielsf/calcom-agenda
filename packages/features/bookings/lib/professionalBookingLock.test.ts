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
    mockFindBookings.mockResolvedValue([{ status: "PENDING", createdAt: new Date(), metadata: null }]);
    const start = new Date("2026-12-20T15:00:00.000Z");
    const end = new Date("2026-12-20T15:30:00.000Z");
    await expect(
      hasProfessionalBookingConflict({ ownerId: 42, start, end, excludeUid: "old-booking" })
    ).resolves.toBe(true);
    expect(mockFindBookings).toHaveBeenCalledWith({
      where: {
        userId: 42,
        status: { in: ["ACCEPTED", "PENDING"] },
        startTime: { lt: end },
        endTime: { gt: start },
        uid: { not: "old-booking" },
      },
      select: { status: true, createdAt: true, metadata: true },
    });
  });

  it("libera hold Pix vencido sem ignorar pending nativo", async () => {
    const start = new Date("2026-12-20T15:00:00.000Z");
    const end = new Date("2026-12-20T15:30:00.000Z");
    mockFindBookings.mockResolvedValueOnce([
      {
        status: "PENDING",
        createdAt: new Date("2026-12-20T14:00:00.000Z"),
        metadata: { requiresBookingPayment: true, nexusPaymentExpiresAt: "2020-01-01T00:00:00.000Z" },
      },
    ]);
    await expect(hasProfessionalBookingConflict({ ownerId: 42, start, end })).resolves.toBe(false);

    mockFindBookings.mockResolvedValueOnce([
      { status: "PENDING", createdAt: new Date("2026-12-20T14:00:00.000Z"), metadata: null },
    ]);
    await expect(hasProfessionalBookingConflict({ ownerId: 42, start, end })).resolves.toBe(true);
  });
});
