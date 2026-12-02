// @vitest-environment node

import { describe, expect, it, vi } from "vitest";
import { ensureTeamMembershipOnLogin, parseTeamRole, type TeamMembershipDeps } from "./teamMembershipOnLogin";

function makeDeps(opts: { team?: number | null; created?: number; promoted?: number; accepted?: number }) {
  const deps = {
    findTeamIdBySlug: vi.fn().mockResolvedValue(opts.team === undefined ? 5 : opts.team),
    createMembership: vi.fn().mockResolvedValue(opts.created === undefined ? 1 : opts.created),
    promoteMember: vi.fn().mockResolvedValue(opts.promoted ?? 0),
    acceptExistingMember: vi.fn().mockResolvedValue(opts.accepted ?? 0),
  } satisfies TeamMembershipDeps;
  return deps;
}
const base = { userId: 9, teamSlug: "equipe-abc" };

describe("ensureTeamMembershipOnLogin", () => {
  it("admin novo entra como ADMIN aceito", async () => {
    const d = makeDeps({});
    expect(await ensureTeamMembershipOnLogin({ ...base, teamRole: "admin" }, d)).toBe("created_admin");
    expect(d.createMembership).toHaveBeenCalledWith(9, 5, "ADMIN");
  });

  it("member novo entra como MEMBER", async () => {
    const d = makeDeps({});
    expect(await ensureTeamMembershipOnLogin({ ...base, teamRole: "member" }, d)).toBe("created_member");
    expect(d.createMembership).toHaveBeenCalledWith(9, 5, "MEMBER");
  });

  it("member existente vira ADMIN quando o claim pede admin", async () => {
    const d = makeDeps({ created: 0, promoted: 1 });
    expect(await ensureTeamMembershipOnLogin({ ...base, teamRole: "admin" }, d)).toBe("promoted");
    expect(d.promoteMember).toHaveBeenCalledWith(9, 5);
  });

  it("admin existente nao e rebaixado por claim member", async () => {
    const d = makeDeps({ created: 0 });
    expect(await ensureTeamMembershipOnLogin({ ...base, teamRole: "member" }, d)).toBe("unchanged");
    expect(d.promoteMember).not.toHaveBeenCalled();
    expect(d.acceptExistingMember).toHaveBeenCalledWith(9, 5);
  });

  it("owner fica intacto com admin ou member", async () => {
    for (const role of ["admin", "member"] as const) {
      const d = makeDeps({ created: 0 });
      expect(await ensureTeamMembershipOnLogin({ ...base, teamRole: role }, d)).toBe("unchanged");
      expect(d.promoteMember).toHaveBeenCalledTimes(role === "admin" ? 1 : 0);
      expect(d.acceptExistingMember).toHaveBeenCalledWith(9, 5);
    }
  });

  it("equipe inexistente: nao cria nada", async () => {
    const d = makeDeps({ team: null });
    expect(await ensureTeamMembershipOnLogin({ ...base, teamRole: "admin" }, d)).toBe("no_team");
    expect(d.createMembership).not.toHaveBeenCalled();
    expect(d.promoteMember).not.toHaveBeenCalled();
    expect(d.acceptExistingMember).not.toHaveBeenCalled();
  });

  it("claim ausente ou sem slug: ignora sem tocar no banco", async () => {
    const d = makeDeps({});
    expect(await ensureTeamMembershipOnLogin({ ...base, teamRole: null }, d)).toBe("ignored");
    expect(await ensureTeamMembershipOnLogin({ userId: 9, teamSlug: null, teamRole: "admin" }, d)).toBe("ignored");
    expect(d.findTeamIdBySlug).not.toHaveBeenCalled();
  });

  it("membro pendente e aceito sem mudar o papel", async () => {
    const d = makeDeps({ created: 0, accepted: 1 });
    expect(await ensureTeamMembershipOnLogin({ ...base, teamRole: "member" }, d)).toBe("accepted");
    expect(d.acceptExistingMember).toHaveBeenCalledWith(9, 5);
  });

  it("corrida de criacao nao altera OWNER que apareceu entre as operacoes", async () => {
    const d = makeDeps({ created: 0 });
    expect(await ensureTeamMembershipOnLogin({ ...base, teamRole: "admin" }, d)).toBe("unchanged");
    expect(d.promoteMember).toHaveBeenCalledWith(9, 5);
    expect(d.acceptExistingMember).toHaveBeenCalledWith(9, 5);
  });
});

describe("parseTeamRole", () => {
  it("so aceita admin e member", () => {
    expect(parseTeamRole("admin")).toBe("admin");
    expect(parseTeamRole("member")).toBe("member");
    for (const v of ["owner", "ADMIN", "", undefined, null, 1]) expect(parseTeamRole(v)).toBeNull();
  });
});
