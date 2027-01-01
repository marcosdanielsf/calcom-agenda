// @vitest-environment node

import { createHash, createHmac } from "node:crypto";
import {
  createP2002Error,
  prismaMock,
  resetPrismaMock,
} from "@calcom/features/auth/signup/handlers/__tests__/mocks/prisma.mocks";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const logSpies = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
const createUser = vi.hoisted(() => vi.fn());

vi.mock("@calcom/prisma", async () => {
  const { createPrismaMock } = await import(
    "@calcom/features/auth/signup/handlers/__tests__/mocks/prisma.mocks"
  );
  return createPrismaMock();
});
vi.mock("@calcom/lib/logger", () => ({ default: { getSubLogger: () => logSpies, ...logSpies } }));
vi.mock("@calcom/lib/constants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@calcom/lib/constants")>()),
  WEBAPP_URL: "https://agenda.socialfy.me",
}));
vi.mock("@calcom/lib/server/username", () => ({
  isUsernameReservedDueToMigration: vi.fn().mockResolvedValue(false),
}));
vi.mock("@calcom/features/di/containers/UserRepository", () => ({
  getUserRepository: () => ({ create: createUser }),
}));
vi.mock("@calcom/prisma/enums", () => ({
  CreationSource: { WEBAPP: "WEBAPP" },
  UserPermissionRole: { USER: "USER" },
  MembershipRole: { OWNER: "OWNER", ADMIN: "ADMIN", MEMBER: "MEMBER" },
  SchedulingType: { ROUND_ROBIN: "ROUND_ROBIN", COLLECTIVE: "COLLECTIVE" },
  WebhookTriggerEvents: {
    BOOKING_CREATED: "BOOKING_CREATED",
    BOOKING_REQUESTED: "BOOKING_REQUESTED",
    BOOKING_RESCHEDULED: "BOOKING_RESCHEDULED",
    BOOKING_CANCELLED: "BOOKING_CANCELLED",
    BOOKING_PAYMENT_INITIATED: "BOOKING_PAYMENT_INITIATED",
  },
}));

import { POST } from "./route";

const ISS = "https://nexus.socialfy.me";
const AUD = "https://agenda.socialfy.me/api/nexus/event-types";
const SERVICO = "33333333-3333-4333-8333-333333333333";

let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;
let publicPem: string;

const entrada = (extra: Record<string, unknown> = {}) => ({
  nexusServiceId: SERVICO,
  eventTypeId: null,
  title: "Dermaplaning",
  lengthMinutes: 60,
  description: "Esfoliacao",
  hidden: false,
  position: 2,
  ...extra,
});

const sha = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");

async function sign(body: string, claims: Record<string, unknown> = {}, key?: CryptoKey) {
  const now = Math.floor(Date.now() / 1000);
  const c = { aud: AUD, bsh: sha(body), jti: crypto.randomUUID(), ...claims };
  return new SignJWT({ email: "ana@example.com", name: "Ana", bsh: c.bsh })
    .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
    .setIssuer(ISS)
    .setAudience(c.aud as string)
    .setSubject("nexus-user-1")
    .setIssuedAt(now)
    .setExpirationTime(now + 30)
    .setJti(c.jti as string)
    .sign(key ?? privateKey);
}

function req(body: string, token: string | null) {
  return new NextRequest("https://agenda.socialfy.me/api/nexus/event-types", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body,
  });
}

async function okCall(extra: Record<string, unknown> = {}) {
  const body = JSON.stringify(entrada(extra));
  return POST(req(body, await sign(body)));
}

beforeAll(async () => {
  const a = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const b = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  privateKey = a.privateKey as CryptoKey;
  otherPrivateKey = b.privateKey as CryptoKey;
  publicPem = await exportSPKI(a.publicKey);
});

beforeEach(() => {
  resetPrismaMock();
  Object.values(logSpies).forEach((s) => s.mockClear());
  createUser.mockReset();
  vi.stubEnv("NEXUS_AGENDA_SSO_PUBLIC_KEY", publicPem);
  prismaMock.verificationToken.create.mockResolvedValue({} as never);
  prismaMock.account.findUnique.mockResolvedValue({
    user: { id: 42, email: "ana@example.com", name: "Ana" },
  } as never);
  prismaMock.eventType.findFirst.mockResolvedValue(null as never);
  prismaMock.eventType.create.mockResolvedValue({ id: 7, slug: "dermaplaning" } as never);
  prismaMock.eventType.update.mockResolvedValue({ id: 7, slug: "dermaplaning" } as never);
  prismaMock.user.findUnique.mockResolvedValue({ username: "ana" } as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /api/nexus/event-types, recusas", () => {
  it("sem a chave publica responde 503 sem tocar o banco", async () => {
    vi.stubEnv("NEXUS_AGENDA_SSO_PUBLIC_KEY", "");
    const res = await okCall();
    expect(res.status).toBe(503);
    expect(prismaMock.verificationToken.create).not.toHaveBeenCalled();
  });

  it("sem Bearer, com outra chave ou com o destino do login unico responde 401", async () => {
    const body = JSON.stringify(entrada());
    expect((await POST(req(body, null))).status).toBe(401);
    expect((await POST(req(body, await sign(body, {}, otherPrivateKey)))).status).toBe(401);
    const doLogin = await sign(body, { aud: "https://agenda.socialfy.me" });
    expect((await POST(req(body, doLogin))).status).toBe(401);
    expect(prismaMock.eventType.create).not.toHaveBeenCalled();
  });

  it("corpo trocado depois de assinado responde 401", async () => {
    const assinado = JSON.stringify(entrada());
    const trocado = JSON.stringify(entrada({ lengthMinutes: 600 }));
    const res = await POST(req(trocado, await sign(assinado)));
    expect(res.status).toBe(401);
    expect(prismaMock.verificationToken.create).not.toHaveBeenCalled();
  });

  it("corpo invalido responde 400 sem queimar o token", async () => {
    const body = JSON.stringify(entrada({ lengthMinutes: 0, extra: "x" }));
    const res = await POST(req(body, await sign(body)));
    expect(res.status).toBe(400);
    expect(prismaMock.verificationToken.create).not.toHaveBeenCalled();
  });

  it("token reusado responde 401", async () => {
    prismaMock.verificationToken.create.mockRejectedValue(createP2002Error(["token"]) as never);
    const res = await okCall();
    expect(res.status).toBe(401);
    expect(prismaMock.eventType.create).not.toHaveBeenCalled();
  });

  it("email do dono ja usado por outra conta responde 409", async () => {
    prismaMock.account.findUnique.mockResolvedValue(null as never);
    prismaMock.user.findFirst.mockResolvedValue({ id: 99 } as never);
    const res = await okCall();
    expect(res.status).toBe(409);
    expect(prismaMock.eventType.create).not.toHaveBeenCalled();
  });
});

describe("POST /api/nexus/event-types, gravacao", () => {
  it("cria o tipo na conta do dono, com o servico no metadata e a ordem invertida", async () => {
    const res = await okCall({ requiresBookingPayment: true });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ eventTypeId: 7, slug: "dermaplaning", username: "ana" });
    const args = prismaMock.eventType.create.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(args.data).toMatchObject({
      title: "Dermaplaning",
      length: 60,
      description: "Esfoliacao",
      hidden: false,
      position: 100000 - 2,
      slug: "dermaplaning",
      metadata: { nexusServiceId: SERVICO, requiresBookingPayment: true },
      owner: { connect: { id: 42 } },
      users: { connect: { id: 42 } },
    });
  });

  it("atualiza o marcador de pagamento sem apagar metadata existente", async () => {
    prismaMock.eventType.findFirst.mockResolvedValueOnce({
      id: 7,
      slug: "dermaplaning",
      bookingFields: [],
      metadata: { nexusServiceId: SERVICO, nexusAppearance: { primaryColor: "#123456" } },
    } as never);
    await okCall({ eventTypeId: 7, requiresBookingPayment: true });
    const args = prismaMock.eventType.update.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(args.data.metadata).toEqual({
      nexusServiceId: SERVICO,
      nexusAppearance: { primaryColor: "#123456" },
      requiresBookingPayment: true,
    });
  });

  it("atualiza pelo id que o Nexus guardou, so se for do dono, e nao muda o slug", async () => {
    prismaMock.eventType.findFirst.mockResolvedValueOnce({ id: 7, slug: "dermaplaning" } as never);
    const res = await okCall({ eventTypeId: 7, title: "Dermaplaning Plus", lengthMinutes: 45, hidden: true });
    expect(res.status).toBe(200);
    const busca = prismaMock.eventType.findFirst.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(busca.where).toEqual({ id: 7, userId: 42 });
    const args = prismaMock.eventType.update.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(args.data).toEqual({
      title: "Dermaplaning Plus",
      length: 45,
      description: "Esfoliacao",
      hidden: true,
      position: 100000 - 2,
    });
    expect(prismaMock.eventType.create).not.toHaveBeenCalled();
  });

  it("sem id guardado, casa pelo servico antes de criar outro", async () => {
    prismaMock.eventType.findFirst.mockResolvedValueOnce({ id: 9, slug: "dermaplaning" } as never);
    const res = await okCall();
    expect(res.status).toBe(200);
    expect((await res.json()).eventTypeId).toBe(7);
    const busca = prismaMock.eventType.findFirst.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(busca.where).toEqual({ userId: 42, metadata: { path: ["nexusServiceId"], equals: SERVICO } });
    expect(prismaMock.eventType.create).not.toHaveBeenCalled();
  });

  it("grava os dois intervalos na criação e permite zerar um sem alterar o outro", async () => {
    const created = await okCall({ beforeEventBuffer: 10, afterEventBuffer: 15 });
    expect(created.status).toBe(200);
    expect(prismaMock.eventType.create.mock.calls[0][0].data).toMatchObject({
      beforeEventBuffer: 10,
      afterEventBuffer: 15,
    });
    prismaMock.eventType.findFirst.mockResolvedValueOnce({ id: 7, slug: "dermaplaning" } as never);
    const updated = await okCall({ eventTypeId: 7, beforeEventBuffer: 0 });
    expect(updated.status).toBe(200);
    const update = prismaMock.eventType.update.mock.calls[0][0].data;
    expect(update).toHaveProperty("beforeEventBuffer", 0);
    expect(update).not.toHaveProperty("afterEventBuffer");
  });

  it("sincroniza a pausa, permite removê-la e exige tempo para finalizar o serviço", async () => {
    const created = await okCall({ lengthMinutes: 60, nexusProcessing: { inicioMin: 10, duracaoMin: 30 } });
    expect(created.status).toBe(200);
    expect(prismaMock.eventType.create.mock.calls[0][0].data.metadata).toMatchObject({
      nexusProcessing: "10:30",
    });

    prismaMock.eventType.findFirst.mockResolvedValueOnce({
      id: 7,
      slug: "dermaplaning",
      metadata: { nexusServiceId: SERVICO, nexusProcessing: "10:30" },
    } as never);
    expect((await okCall({ eventTypeId: 7, nexusProcessing: null })).status).toBe(200);
    expect(prismaMock.eventType.update.mock.calls[0][0].data.metadata).toMatchObject({
      nexusProcessing: null,
    });

    expect(
      (await okCall({ lengthMinutes: 40, nexusProcessing: { inicioMin: 10, duracaoMin: 30 } })).status
    ).toBe(400);
  });

  it("slug ocupado tenta outro", async () => {
    prismaMock.eventType.create
      .mockRejectedValueOnce(createP2002Error(["userId", "slug"]) as never)
      .mockResolvedValueOnce({ id: 8, slug: "dermaplaning-ab12" } as never);
    const res = await okCall();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ eventTypeId: 8, slug: "dermaplaning-ab12", username: "ana" });
    expect(prismaMock.eventType.create).toHaveBeenCalledTimes(2);
  });
});

describe("POST /api/nexus/event-types, webhook escopado da conta da pagina", () => {
  const TENANT = "11111111-1111-4111-8111-111111111111";
  const SUBCONTA = "loc_abc";
  const escopo = { tenantId: TENANT, workspaceKey: SUBCONTA };
  const derivado = createHmac("sha256", "mestre")
    .update(`agenda-webhook:${TENANT}:${SUBCONTA}`)
    .digest("hex");

  beforeEach(() => {
    vi.stubEnv("NEXUS_AGENDA_MOTOR_WEBHOOK_URL", "https://nexus.socialfy.me/api/agenda/motor/webhook");
    vi.stubEnv("NEXUS_AGENDA_TEAM_WEBHOOK_SECRET", "mestre");
    prismaMock.webhook.findMany.mockResolvedValue([] as never);
    prismaMock.webhook.deleteMany.mockResolvedValue({ count: 0 } as never);
    prismaMock.webhook.create.mockResolvedValue({} as never);
    prismaMock.webhook.update.mockResolvedValue({} as never);
  });

  it("cria o webhook com a url escopada e o segredo derivado, e nao grava o escopo no tipo", async () => {
    const res = await okCall(escopo);
    expect(res.status).toBe(200);
    const tipo = prismaMock.eventType.create.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(tipo.data).not.toHaveProperty("tenantId");
    expect(tipo.data).not.toHaveProperty("workspaceKey");
    const args = prismaMock.webhook.create.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(args.data).toMatchObject({
      subscriberUrl: `https://nexus.socialfy.me/api/agenda/motor/webhook?tenant=${TENANT}&workspace=${SUBCONTA}`,
      secret: derivado,
      active: true,
      eventType: { connect: { id: 7 } },
    });
    expect(args.data.eventTriggers).toEqual(
      expect.arrayContaining(["BOOKING_CREATED", "BOOKING_RESCHEDULED", "BOOKING_CANCELLED"])
    );
    // Webhook de nivel de usuario da conta: mesmo destino e segredo, sem tipo.
    const conta = prismaMock.webhook.create.mock.calls[1][0] as { data: Record<string, unknown> };
    expect(conta.data).toMatchObject({
      subscriberUrl: args.data.subscriberUrl,
      secret: derivado,
      user: { connect: {} },
    });
    expect(conta.data).not.toHaveProperty("eventType");
  });

  it("editar o tipo atualiza o webhook que ja existe e nao cria outro", async () => {
    prismaMock.eventType.findFirst.mockResolvedValueOnce({ id: 7, slug: "dermaplaning" } as never);
    prismaMock.webhook.findMany.mockResolvedValue([{ id: "wh-1" }] as never);
    const res = await okCall({ ...escopo, eventTypeId: 7, title: "Dermaplaning Plus" });
    expect(res.status).toBe(200);
    expect(prismaMock.webhook.create).not.toHaveBeenCalled();
    const busca = prismaMock.webhook.findMany.mock.calls[0][0] as { where: Record<string, unknown> };
    expect(busca.where).toEqual({
      eventTypeId: 7,
      subscriberUrl: { startsWith: "https://nexus.socialfy.me/api/agenda/motor/webhook" },
    });
    const upd = prismaMock.webhook.update.mock.calls[0][0] as {
      where: unknown;
      data: Record<string, unknown>;
    };
    expect(upd.where).toEqual({ id: "wh-1" });
    expect(upd.data).toMatchObject({ secret: derivado, active: true });
  });

  it("corpo sem os campos de conta funciona como antes e nao toca em webhook nem exige env", async () => {
    vi.stubEnv("NEXUS_AGENDA_MOTOR_WEBHOOK_URL", "");
    vi.stubEnv("NEXUS_AGENDA_TEAM_WEBHOOK_SECRET", "");
    const res = await okCall();
    expect(res.status).toBe(200);
    expect(prismaMock.webhook.findMany).not.toHaveBeenCalled();
    expect(prismaMock.webhook.create).not.toHaveBeenCalled();
    expect(prismaMock.webhook.update).not.toHaveBeenCalled();
  });

  it("com escopo e sem envs do webhook responde 503 sem gravar o tipo nem queimar o token", async () => {
    vi.stubEnv("NEXUS_AGENDA_TEAM_WEBHOOK_SECRET", "");
    const res = await okCall(escopo);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "agenda_webhook_unconfigured" });
    expect(prismaMock.verificationToken.create).not.toHaveBeenCalled();
    expect(prismaMock.eventType.create).not.toHaveBeenCalled();
  });

  it("so um dos dois campos de conta responde 400", async () => {
    expect((await okCall({ tenantId: TENANT })).status).toBe(400);
    expect((await okCall({ workspaceKey: SUBCONTA })).status).toBe(400);
    expect((await okCall({ tenantId: "nao-e-uuid", workspaceKey: SUBCONTA })).status).toBe(400);
    expect(prismaMock.eventType.create).not.toHaveBeenCalled();
  });

  it("webhook que falha depois do tipo gravado responde 500, e o retry converge sem tipo nem webhook duplicado", async () => {
    prismaMock.webhook.create.mockRejectedValueOnce(new Error("db fora") as never);
    const primeira = await okCall(escopo);
    expect(primeira.status).toBe(500);
    expect(prismaMock.eventType.create).toHaveBeenCalledTimes(1);
    // Retry: o tipo ja existe (casado pelo servico) e o webhook ainda nao.
    prismaMock.eventType.findFirst.mockResolvedValueOnce({ id: 7, slug: "dermaplaning" } as never);
    const segunda = await okCall(escopo);
    expect(segunda.status).toBe(200);
    expect(prismaMock.eventType.create).toHaveBeenCalledTimes(1);
    // Uma tentativa falhou. O retry cria um webhook do tipo e um da conta.
    expect(prismaMock.webhook.create).toHaveBeenCalledTimes(3);
    expect(prismaMock.webhook.create.mock.calls[1][0].data).toHaveProperty("eventType");
    expect(prismaMock.webhook.create.mock.calls[2][0].data).toHaveProperty("user");
    expect(prismaMock.webhook.update).not.toHaveBeenCalled();
  });

  it("webhooks repetidos do mesmo destino: atualiza o primeiro e apaga os extras", async () => {
    prismaMock.webhook.findMany.mockResolvedValue([{ id: "a" }, { id: "b" }, { id: "c" }] as never);
    const res = await okCall(escopo);
    expect(res.status).toBe(200);
    expect((prismaMock.webhook.update.mock.calls[0][0] as { where: unknown }).where).toEqual({ id: "a" });
    expect(prismaMock.webhook.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["b", "c"] } } });
    expect(prismaMock.webhook.create).not.toHaveBeenCalled();
  });
});

describe("POST /api/nexus/event-types, endereco do atendimento", () => {
  const pergunta = {
    name: "serviceAddress",
    type: "address",
    label: "Endereço do atendimento",
    required: true,
    hidden: false,
    editable: "user",
    sources: [{ id: "user", type: "user", label: "User", fieldRequired: true }],
  };
  const telefone = {
    defaultLabel: "phone_number",
    type: "phone",
    name: "attendeePhoneNumber",
    required: true,
    hidden: false,
    editable: "system-but-optional",
    sources: [{ label: "Default", id: "default", type: "default" }],
  };
  const doDono = { name: "pet", type: "text", label: "Nome do pet", required: false, editable: "user" };
  const doSistema = {
    name: "email",
    type: "email",
    defaultLabel: "email_address",
    editable: "system-but-optional",
  };

  const dadosDoUpdate = () =>
    (prismaMock.eventType.update.mock.calls[0][0] as { data: Record<string, unknown> }).data;

  it("true na criacao grava a pergunta obrigatoria de endereco", async () => {
    const res = await okCall({ requireServiceAddress: true });
    expect(res.status).toBe(200);
    const args = prismaMock.eventType.create.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(args.data.bookingFields).toEqual([telefone, pergunta]);
  });

  it("true preserva as perguntas do dono e as de sistema", async () => {
    prismaMock.eventType.findFirst.mockResolvedValueOnce({
      id: 7,
      slug: "dermaplaning",
      bookingFields: [doSistema, doDono],
    } as never);
    await okCall({ eventTypeId: 7, requireServiceAddress: true });
    expect(dadosDoUpdate().bookingFields).toEqual([doSistema, doDono, telefone, pergunta]);
  });

  it("true de novo nao duplica nem troca o rotulo editado pelo dono", async () => {
    const editada = { ...pergunta, label: "Onde fica o pet?" };
    prismaMock.eventType.findFirst.mockResolvedValueOnce({
      id: 7,
      slug: "dermaplaning",
      bookingFields: [doDono, telefone, editada],
    } as never);
    await okCall({ eventTypeId: 7, requireServiceAddress: true });
    expect(dadosDoUpdate()).not.toHaveProperty("bookingFields");
  });

  it("true religa a pergunta que estava oculta ou opcional, sem mexer no rotulo", async () => {
    const frouxa = { ...pergunta, label: "Onde fica o pet?", required: false, hidden: true };
    prismaMock.eventType.findFirst.mockResolvedValueOnce({
      id: 7,
      slug: "dermaplaning",
      bookingFields: [frouxa, doDono],
    } as never);
    await okCall({ eventTypeId: 7, requireServiceAddress: true });
    expect(dadosDoUpdate().bookingFields).toEqual([
      telefone,
      { ...frouxa, required: true, hidden: false },
      doDono,
    ]);
  });

  it("endereco ja pedido sem telefone obrigatorio: liga o telefone que estava oculto", async () => {
    const oculto = { ...telefone, required: false, hidden: true };
    prismaMock.eventType.findFirst.mockResolvedValueOnce({
      id: 7,
      slug: "dermaplaning",
      bookingFields: [oculto, pergunta],
    } as never);
    await okCall({ eventTypeId: 7, requireServiceAddress: true });
    expect(dadosDoUpdate().bookingFields).toEqual([telefone, pergunta]);
  });

  it("false remove so a pergunta de endereco", async () => {
    prismaMock.eventType.findFirst.mockResolvedValueOnce({
      id: 7,
      slug: "dermaplaning",
      bookingFields: [doSistema, pergunta, doDono],
    } as never);
    await okCall({ eventTypeId: 7, requireServiceAddress: false });
    expect(dadosDoUpdate().bookingFields).toEqual([doSistema, doDono]);
  });

  it("false sem a pergunta nao grava nada", async () => {
    prismaMock.eventType.findFirst.mockResolvedValueOnce({
      id: 7,
      slug: "dermaplaning",
      bookingFields: [doDono],
    } as never);
    await okCall({ eventTypeId: 7, requireServiceAddress: false });
    expect(dadosDoUpdate()).not.toHaveProperty("bookingFields");
  });

  it("ausente (Nexus antigo) nao toca nas perguntas, nem na criacao nem na atualizacao", async () => {
    await okCall();
    const criado = prismaMock.eventType.create.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(criado.data).not.toHaveProperty("bookingFields");
    prismaMock.eventType.findFirst.mockResolvedValueOnce({
      id: 7,
      slug: "dermaplaning",
      bookingFields: [doDono, pergunta],
    } as never);
    await okCall({ eventTypeId: 7 });
    expect(dadosDoUpdate()).not.toHaveProperty("bookingFields");
  });

  it("requireServiceAddress que nao e booleano responde 400", async () => {
    expect((await okCall({ requireServiceAddress: "sim" })).status).toBe(400);
    expect(prismaMock.eventType.create).not.toHaveBeenCalled();
  });
});
