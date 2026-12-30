import process from "node:process";
import { WEBAPP_URL } from "@calcom/lib/constants";
import logger from "@calcom/lib/logger";
import { isAllowedOrigin, normalizeTheme, resolveDestRoute } from "@lib/nexus-sso/config";
import {
  consumeJti,
  NexusSsoEmailConflictError,
  NexusSsoJtiReusedError,
  resolveNexusUser,
} from "@lib/nexus-sso/provision";
import { ensureNexusUserWebhook } from "@lib/nexus-sso/eventTypes";
import { prepareAttendanceWebhook, teamSlugFor, webhookFor } from "@lib/nexus-sso/teamEventTypes";
import { ensureTeamMembershipOnLogin, type TeamMembershipDeps } from "@lib/nexus-sso/teamMembershipOnLogin";
import { buildSessionCookie } from "@lib/nexus-sso/session";
import { importNexusPublicKey, verifyNexusToken } from "@lib/nexus-sso/verifyToken";
import prisma from "@calcom/prisma";
import { MembershipRole } from "@calcom/prisma/enums";
import { type NextRequest, NextResponse } from "next/server";

const log = logger.getSubLogger({ prefix: ["nexus-sso"] });

const fail = (error: string, status: number) =>
  NextResponse.json({ error }, { status, headers: { "Cache-Control": "no-store" } });

const teamMembershipDeps: TeamMembershipDeps = {
  findTeamIdBySlug: async (slug) =>
    (await prisma.team.findFirst({ where: { slug, parentId: null }, select: { id: true } }))?.id ?? null,
  createMembership: async (userId, teamId, role) => {
    const result = await prisma.membership.createMany({
      data: { userId, teamId, accepted: true, role: role === "ADMIN" ? MembershipRole.ADMIN : MembershipRole.MEMBER },
      skipDuplicates: true,
    });
    return result.count;
  },
  promoteMember: async (userId, teamId) => {
    const result = await prisma.membership.updateMany({
      where: { userId, teamId, role: MembershipRole.MEMBER },
      data: { accepted: true, role: MembershipRole.ADMIN },
    });
    return result.count;
  },
  acceptExistingMember: async (userId, teamId) => {
    const result = await prisma.membership.updateMany({
      where: { userId, teamId, accepted: false, role: { in: [MembershipRole.ADMIN, MembershipRole.MEMBER] } },
      data: { accepted: true },
    });
    return result.count;
  },
};

async function handler(req: NextRequest) {
  const rawKey = process.env.NEXUS_AGENDA_SSO_PUBLIC_KEY;
  const secret = process.env.NEXTAUTH_SECRET;
  if (!rawKey || !secret) return fail("agenda_sso_unavailable", 503);
  let key: Awaited<ReturnType<typeof importNexusPublicKey>>;
  try {
    key = await importNexusPublicKey(rawKey);
  } catch {
    log.error("chave publica do SSO invalida");
    return fail("agenda_sso_unavailable", 503);
  }

  if (!isAllowedOrigin(req.headers.get("origin"))) return fail("forbidden_origin", 403);

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return fail("bad_request", 400);
  }
  const token = form.get("token");
  const dest = form.get("dest");
  const theme = normalizeTheme(form.get("theme"));

  if (typeof token !== "string" || token.length === 0 || token.length > 4096) {
    return fail("invalid_token", 401);
  }
  let claims: Awaited<ReturnType<typeof verifyNexusToken>>;
  try {
    claims = await verifyNexusToken(token, key);
  } catch {
    return fail("invalid_token", 401);
  }

  // dest antes do jti: destino recusado nao queima o token.
  const route = resolveDestRoute(dest);
  if (!route) return fail("invalid_dest", 400);

  try {
    await consumeJti(claims.jti, claims.exp);
  } catch (e) {
    if (e instanceof NexusSsoJtiReusedError) return fail("invalid_token", 401);
    throw e;
  }

  let user: Awaited<ReturnType<typeof resolveNexusUser>>;
  try {
    user = await resolveNexusUser({ sub: claims.sub, email: claims.email, name: claims.name });
  } catch (e) {
    if (e instanceof NexusSsoEmailConflictError) return fail("agenda_email_conflict", 409);
    throw e;
  }

  // Cobre conta que ja existe: servico criado na tela do motor nao tem webhook proprio. Falha aqui nao derruba o login.
  if (claims.scope) {
    try {
      await ensureNexusUserWebhook(user.id, webhookFor(claims.scope));
      await prepareAttendanceWebhook(claims.scope, user.id);
    } catch {
      log.error("nao garantiu o webhook da conta", {
        userId: user.id,
        reason: "webhook",
      });
    }
  }

  // Paridade com o GHL: quem entra pelo Nexus vira membro da equipe da subconta (se ela existir). Falha aqui nao derruba o login.
  if (claims.team) {
    try {
      const outcome = await ensureTeamMembershipOnLogin(
        {
          userId: user.id,
          teamSlug: teamSlugFor({ tenantId: claims.team.tenantId, workspaceKey: claims.team.workspaceKey }),
          teamRole: claims.team.role,
        },
        teamMembershipDeps
      );
      log.info("membro da equipe no login", { userId: user.id, outcome });
    } catch {
      log.error("nao garantiu o membro da equipe", {
        userId: user.id,
        reason: "membership",
      });
    }
  }

  const cookie = await buildSessionCookie({ user, secret, webappUrl: WEBAPP_URL });
  const res = NextResponse.redirect(`${WEBAPP_URL}${route}?shell=nexus&theme=${theme}`, 303);
  res.headers.set("Cache-Control", "no-store");
  res.cookies.set(cookie.name, cookie.value, cookie.options);
  return res;
}

export async function POST(req: NextRequest, _ctx?: unknown) {
  try {
    return await handler(req);
  } catch {
    // Nunca logar token, corpo ou detalhes do banco.
    log.error("falha no login unico", { reason: "unexpected" });
    return fail("agenda_sso_error", 500);
  }
}
