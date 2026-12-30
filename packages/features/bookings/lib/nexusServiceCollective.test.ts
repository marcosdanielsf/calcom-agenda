import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateNexusServiceCollective } from "./nexusServiceCollective";

const { account, webhook } = vi.hoisted(() => ({
  account: { findMany: vi.fn() },
  webhook: { findFirst: vi.fn() },
}));
vi.mock("@calcom/prisma", () => ({ prisma: { account, webhook } }));

const tenant = "cf0ac4e6-162b-4c34-8544-7c4d80122cc1";
const subject = "1deacf54-13fd-4c98-bdda-c79ede9ae45f";
const calendar = {
  eventTypeId: 7,
  teamId: 8,
  serviceId: "39852909-17cc-4857-a48e-85cffe0fedba",
  pageId: "6cd1c841-222e-4d5b-bbe1-5ea024509478",
  hostIds: [42, 43],
  lengthMinutes: 30,
};
const workspace = "scope-test";
const origin = "https://nexus.example.test";
const webhookPath = "/api/nexus/agenda/motor/webhook";
const key = "fixture-scope-key";
const hosts = [`${subject}:${workspace}`, `${calendar.serviceId}:${workspace}`];

describe("validateNexusServiceCollective", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("NEXUS_AGENDA_MOTOR_WEBHOOK_URL", `${origin}${webhookPath}`);
    const subscriberUrl = `${origin}${webhookPath}?tenant=${tenant}&workspace=${workspace}`;
    webhook.findFirst.mockResolvedValue({ subscriberUrl, secret: key });
    account.findMany.mockResolvedValue(
      hosts.map((providerAccountId, index) => ({ userId: index + 42, providerAccountId }))
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("uses the configured origin and scoped domain signature, then checks the exact roster", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ lengthMinutes: 30, hosts }))
      .mockResolvedValueOnce(Response.json({ lengthMinutes: 30, hosts: [hosts[0], `${subject}:other`] }));
    vi.stubGlobal("fetch", fetch);
    await expect(validateNexusServiceCollective(42, calendar)).resolves.toBeUndefined();
    const [url, options] = fetch.mock.calls[0];
    expect(String(url)).toBe(
      `${origin}/api/nexus/agenda/motor/coletivo/validar?tenant=${tenant}&workspace=${workspace}`
    );
    expect(options.redirect).toBe("error");
    expect(options.headers["x-cal-signature-256"]).toBe(
      createHmac("sha256", key)
        .update("agenda-service-collective-validation:v1:")
        .update(options.body)
        .digest("hex")
    );
    expect(JSON.parse(options.body)).toMatchObject({
      userId: subject,
      pageId: calendar.pageId,
      serviceId: calendar.serviceId,
    });
    await expect(validateNexusServiceCollective(42, calendar)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("refuses an unrelated callback origin or missing host account before the network", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const broken = {
      subscriberUrl: `https://wrong.example.test${webhookPath}?tenant=${tenant}&workspace=${workspace}`,
      secret: key,
    };
    webhook.findFirst.mockResolvedValueOnce(broken);
    await expect(validateNexusServiceCollective(42, calendar)).rejects.toMatchObject({ statusCode: 503 });
    account.findMany.mockResolvedValueOnce([{ userId: 42, providerAccountId: hosts[0] }]);
    await expect(validateNexusServiceCollective(42, calendar)).rejects.toMatchObject({ statusCode: 409 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
