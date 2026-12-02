// Criado: 2026-12-02 BRT. Paridade com o GHL: calendario e da subconta, cada pessoa entra com o proprio
// login e quem e admin ve tudo. No login unico vindo do Nexus a pessoa vira membro da EQUIPE da subconta
// (a mesma equipe que teamEventTypes cria, slug por hash de conta e subconta), se ela existir.
// Logica pura: o acesso ao banco entra por `deps`, para testar sem Prisma.

export type TeamRoleClaim = "admin" | "member";

export type TeamMembershipDeps = {
  findTeamIdBySlug: (slug: string) => Promise<number | null>;
  createMembership: (userId: number, teamId: number, role: "ADMIN" | "MEMBER") => Promise<number>;
  promoteMember: (userId: number, teamId: number) => Promise<number>;
  acceptExistingMember: (userId: number, teamId: number) => Promise<number>;
};

export type TeamMembershipOutcome =
  | "ignored"
  | "no_team"
  | "created_admin"
  | "created_member"
  | "promoted"
  | "accepted"
  | "unchanged";

// Valor fora de admin/member (ou ausente) volta null: o comportamento antigo do login fica intacto.
export function parseTeamRole(raw: unknown): TeamRoleClaim | null {
  return raw === "admin" || raw === "member" ? raw : null;
}

export async function ensureTeamMembershipOnLogin(
  input: { userId: number; teamSlug: string | null; teamRole: TeamRoleClaim | null },
  deps: TeamMembershipDeps
): Promise<TeamMembershipOutcome> {
  if (!input.teamSlug || !input.teamRole) return "ignored";
  const teamId = await deps.findTeamIdBySlug(input.teamSlug);
  if (teamId === null) return "no_team"; // equipe inexistente: nao cria nada

  const wantsAdmin = input.teamRole === "admin";
  const created = await deps.createMembership(input.userId, teamId, wantsAdmin ? "ADMIN" : "MEMBER");
  if (created > 0) {
    return wantsAdmin ? "created_admin" : "created_member";
  }
  // As escritas condicionais preservam OWNER mesmo se a membership mudar entre operacoes.
  if (wantsAdmin) {
    const promoted = await deps.promoteMember(input.userId, teamId);
    if (promoted > 0) return "promoted";
  }
  const accepted = await deps.acceptExistingMember(input.userId, teamId);
  if (accepted > 0) return "accepted";
  return "unchanged";
}
