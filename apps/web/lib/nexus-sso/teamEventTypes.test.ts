import { SchedulingType } from "@calcom/prisma/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nexusTeamEventTypeInputSchema, runNexusTeamEventTypeOp } from "./teamEventTypes";

const { db, resolveNexusUser } = vi.hoisted(() => ({
  db: {
    team: { findFirst: vi.fn(), update: vi.fn() },
    membership: { upsert: vi.fn(), deleteMany: vi.fn() },
    host: { upsert: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    eventType: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(),
  },
  resolveNexusUser: vi.fn(),
}));
vi.mock("@calcom/prisma", () => ({ default: db }));
vi.mock("./provision", () => ({ resolveNexusUser }));

const requestKey = "b89a4267-044c-4cc1-99da-6f73d336ffc8";
const payload = {
  op: "upsert",
  tenantId: "3c8eace9-5778-4f72-bacf-7d8996e2aaaa",
  workspaceKey: "workspace-test",
  teamName: "Equipe",
  calendar: {
    eventTypeId: null,
    requestKey,
    serviceCollective: true,
    servicePageId: requestKey,
    title: "Consulta em dupla",
    lengthMinutes: 45,
    description: null,
    kind: "collective",
    distribution: "availability",
    hidden: true,
    hosts: [
      { sub: "first:workspace-test", email: "first@example.com", name: "First", priority: 2 },
      { sub: "second:workspace-test", email: "second@example.com", name: "Second", priority: 2 },
    ],
  },
};

describe("service collective calendar", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NEXUS_AGENDA_MOTOR_WEBHOOK_URL", "http://localhost/api/webhook");
    vi.stubEnv("NEXUS_AGENDA_TEAM_WEBHOOK_SECRET", "test-only");
    db.team.findFirst.mockResolvedValue({ id: 7, slug: "equipe-ficticia", name: "Minha equipe" });
    db.membership.upsert.mockResolvedValue({ id: 6 });
    db.host.findMany.mockResolvedValue([{ userId: 20 }, { userId: 21 }]);
    resolveNexusUser.mockImplementation(({ sub }) =>
      Promise.resolve({ id: sub.startsWith("first:") ? 20 : 21 })
    );
    db.eventType.findMany.mockResolvedValue([
      {
        id: 91,
        schedulingType: SchedulingType.COLLECTIVE,
        hosts: [],
        metadata: { nexusCollectiveServiceId: requestKey, nexusCollectivePageId: requestKey },
      },
      { id: 92, schedulingType: SchedulingType.ROUND_ROBIN, hosts: [] },
    ]);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("uses fixed hosts and reuses the same calendar when the service title changes", async () => {
    const input = nexusTeamEventTypeInputSchema.parse(payload);
    db.eventType.findFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: 91 });
    db.eventType.create.mockResolvedValue({ id: 91 });

    const first = await runNexusTeamEventTypeOp(10, input);
    const updated = await runNexusTeamEventTypeOp(
      10,
      nexusTeamEventTypeInputSchema.parse({
        ...payload,
        calendar: { ...payload.calendar, title: "Novo nome" },
      })
    );
    expect(first?.map(({ eventTypeId }) => eventTypeId)).toEqual([91]);
    expect(first?.[0]?.serviceCollectiveDraft).toBe(true);
    expect(updated?.map(({ eventTypeId }) => eventTypeId)).toEqual([91]);
    expect(db.eventType.create).toHaveBeenCalledTimes(1);
    expect(db.eventType.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          schedulingType: SchedulingType.COLLECTIVE,
          metadata: { nexusCollectiveServiceId: requestKey, nexusCollectivePageId: requestKey },
          hosts: {
            create: [
              expect.objectContaining({ userId: 20, isFixed: true }),
              expect.objectContaining({ userId: 21, isFixed: true }),
            ],
          },
        }),
      })
    );
    expect(db.eventType.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { teamId: 7, metadata: { path: ["nexusCollectiveServiceId"], equals: requestKey } },
      })
    );
    expect(db.team.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { isPrivate: true } });
    expect(db.eventType.update).toHaveBeenCalledWith({
      where: { id: 91 },
      data: expect.objectContaining({ title: "Novo nome" }),
    });
  });

  it("returns the winner of a concurrent create without trying a second slug", async () => {
    db.eventType.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 91 });
    db.eventType.create.mockRejectedValueOnce({ code: "P2002" });
    const result = await runNexusTeamEventTypeOp(10, nexusTeamEventTypeInputSchema.parse(payload));
    expect(result?.map(({ eventTypeId }) => eventTypeId)).toEqual([91]);
    expect(db.eventType.create).toHaveBeenCalledTimes(1);
  });

  it("refuses service requests that target an existing calendar by ID or use round robin", () => {
    for (const override of [
      { eventTypeId: 91 },
      { kind: "round_robin" },
      { hidden: false },
      { hosts: [payload.calendar.hosts[0]] },
    ]) {
      expect(
        nexusTeamEventTypeInputSchema.safeParse({
          ...payload,
          calendar: { ...payload.calendar, ...override },
        }).success
      ).toBe(false);
    }
  });
});
