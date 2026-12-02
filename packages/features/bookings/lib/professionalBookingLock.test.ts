import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  hasProfessionalBookingConflict,
  professionalBookingLockKey,
  withProfessionalBookingLock,
} from "./professionalBookingLock";

const mockQuery = vi.fn();
const mockCount = vi.fn();
const mockTransaction = vi.fn(async (action: (tx: { $queryRaw: typeof mockQuery }) => Promise<unknown>) =>
  action({ $queryRaw: mockQuery })
);

vi.mock("@calcom/prisma", () => ({
  default: {
    $transaction: (...args: Parameters<typeof mockTransaction>) => mockTransaction(...args),
    booking: { count: (...args: unknown[]) => mockCount(...args) },
  },
}));

describe("professionalBookingLock", () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue(undefined);
    mockCount.mockReset();
    mockCount.mockResolvedValue(0);
    mockTransaction.mockClear();
  });

  it("usa a mesma chave estável durante toda a ação", async () => {
    const action = vi.fn(async () => "created");
    await expect(withProfessionalBookingLock(42, action)).resolves.toBe("created");
    expect(professionalBookingLockKey(42)).toBe("nexus-agenda-professional:42");
    expect(mockQuery.mock.calls[0][1]).toBe("nexus-agenda-professional:42");
    expect(action).toHaveBeenCalledOnce();
  });

  it("considera accepted e pending sobrepostos em qualquer tipo pessoal do profissional", async () => {
    mockCount.mockResolvedValue(1);
    const start = new Date("2026-12-20T15:00:00.000Z");
    const end = new Date("2026-12-20T15:30:00.000Z");
    await expect(
      hasProfessionalBookingConflict({ ownerId: 42, start, end, excludeUid: "old-booking" })
    ).resolves.toBe(true);
    expect(mockCount).toHaveBeenCalledWith({
      where: {
        userId: 42,
        status: { in: ["ACCEPTED", "PENDING"] },
        startTime: { lt: end },
        endTime: { gt: start },
        uid: { not: "old-booking" },
      },
    });
  });
});
