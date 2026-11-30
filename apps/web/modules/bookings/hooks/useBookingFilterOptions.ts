import { useLocale } from "@calcom/lib/hooks/useLocale";
import { trpc } from "@calcom/trpc/react";
import { useNexusShell } from "@calcom/web/modules/shell/NexusShell";
import { useSession } from "next-auth/react";
import { useMemo } from "react";

type TeamOption = { id: number; name: string };
type MemberOption = { id: number; name: string | null };

/**
 * Equipes (os "grupos" do Nexus) e pessoas que o filtro da agenda oferece, só no modo Nexus.
 * Equipes saem dos tipos de evento que a pessoa enxerga; pessoas, das equipes que ela administra
 * (o servidor decide e limita a 500). Fora do modo Nexus, e enquanto carrega, ambas ficam undefined.
 */
export function useBookingFilterOptions({ canReadOthersBookings }: { canReadOthersBookings: boolean }): {
  teams: TeamOption[] | undefined;
  members: MemberOption[] | undefined;
  membersTruncated: boolean;
} {
  const nexus = useNexusShell();
  const { t } = useLocale();
  const { data: session } = useSession();
  const listQuery = trpc.viewer.eventTypes.listWithTeam.useQuery(undefined, { enabled: nexus && !!session });
  const membersQuery = trpc.viewer.eventTypes.searchBookingFilterMembers.useQuery(undefined, {
    enabled: nexus && !!session && canReadOthersBookings,
  });

  const eventTypes = listQuery.data;
  const teams = useMemo<TeamOption[] | undefined>(() => {
    if (!eventTypes) return undefined;
    const byId = new Map<number, TeamOption>();
    for (const eventType of eventTypes) {
      if (eventType.team) byId.set(eventType.team.id, eventType.team);
    }
    return Array.from(byId.values());
  }, [eventTypes]);

  const membersData = membersQuery.data;
  const members = useMemo<MemberOption[] | undefined>(
    () =>
      membersData?.members.map((member) => ({
        id: member.id,
        name: member.name ?? t("agenda_member_unnamed"),
      })),
    [membersData, t]
  );

  return { teams: nexus ? teams : undefined, members, membersTruncated: membersData?.truncated ?? false };
}
