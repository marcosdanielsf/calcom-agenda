// Criado: 2026-11-02 BRT. A versao MIT do motor veio com checagem de permissao que sempre aprovava,
// inofensiva enquanto nao existia equipe no banco. Com calendario de equipe, a regra vale de verdade:
// membro aceito da equipe, com um dos papeis exigidos pela chamada.
import prisma from "@calcom/prisma";
import type { MembershipRole } from "@calcom/prisma/enums";

type PermissionCheck = { userId: number; teamId: number; permission?: string; fallbackRoles?: MembershipRole[] };

export class PermissionCheckService {
  constructor(_prisma?: unknown) {}

  async checkPermission({ userId, teamId, fallbackRoles = [] }: PermissionCheck): Promise<boolean> {
    if (!Number.isInteger(userId) || !Number.isInteger(teamId) || fallbackRoles.length === 0) return false;
    const member = await prisma.membership.findFirst({
      where: { userId, teamId, accepted: true, role: { in: fallbackRoles } },
      select: { id: true },
    });
    return member !== null;
  }

  async hasPermission(check: PermissionCheck): Promise<boolean> {
    return this.checkPermission(check);
  }

  // Só "booking.read" é resolvido: equipes em que a pessoa tem um dos papéis exigidos. As demais
  // permissões seguem sem equipe, como na base MIT.
  async getTeamIdsWithPermission(...args: unknown[]): Promise<number[]> {
    const [check] = args as [Partial<PermissionCheck> | undefined];
    const { userId, permission, fallbackRoles = [] } = check ?? {};
    if (permission !== "booking.read" || !Number.isInteger(userId) || fallbackRoles.length === 0) return [];
    const memberships = await prisma.membership.findMany({
      where: { userId, accepted: true, role: { in: fallbackRoles } },
      select: { teamId: true },
    });
    return memberships.map((membership) => membership.teamId);
  }
}
