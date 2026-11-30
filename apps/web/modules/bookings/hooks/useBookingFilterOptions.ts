import { trpc } from "@calcom/trpc/react";
import { useSession } from "next-auth/react";
import { useMemo } from "react";

const MEMBERS_PER_TEAM = 100;

type TeamOption = { id: number; name: string };
type MemberOption = { id: number; name: string | null };

/**
 * Equipes (os "grupos" do Nexus) e pessoas que o filtro da agenda oferece.
 * Equipes saem dos tipos de evento que a pessoa enxerga; pessoas, das equipes de que ela faz parte.
 */
export function useBookingFilterOptions({ canReadOthersBookings }: { canReadOthersBookings: boolean }) {
  const { data: session } = useSession();
  const listQuery = trpc.viewer.eventTypes.listWithTeam.useQuery(undefined, { enabled: !!session });

  const teams = useMemo<TeamOption[]>(() => {
    const byId = new Map<number, TeamOption>();
    for (const eventType of listQuery.data ?? []) {
      if (eventType.team) byId.set(eventType.team.id, eventType.team);
    }
    return Array.from(byId.values());
  }, [listQuery.data]);

  const memberQueries = trpc.useQueries((t) =>
    teams.map((team) =>
      t.viewer.eventTypes.searchTeamMembers(
        { teamId: team.id, limit: MEMBERS_PER_TEAM },
        { enabled: canReadOthersBookings }
      )
    )
  );

  const membersKey = memberQueries.map((query) => query.dataUpdatedAt).join(",");
  // memberQueries muda de identidade a cada render; membersKey acompanha só o conteúdo.
  // biome-ignore lint/correctness/useExhaustiveDependencies: ver comentário acima
  const members = useMemo<MemberOption[]>(() => {
    const byId = new Map<number, MemberOption>();
    for (const query of memberQueries) {
      for (const member of query.data?.members ?? []) {
        byId.set(member.userId, { id: member.userId, name: member.name ?? member.email });
      }
    }
    return Array.from(byId.values());
  }, [membersKey]);

  return { teams, members };
}
