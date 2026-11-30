import { SchedulingType } from "@calcom/prisma/enums";

type Translate = (key: string) => string;

type ListColumnsInput = {
  hidden: boolean;
  length: number;
  schedulingType: SchedulingType | null;
  multipleDuration?: number[];
  groupName: string | null;
};

export type NexusListColumns = {
  group: string;
  duration: string;
  distribution: string;
  status: string;
};

/** Valores das colunas Grupo, Duração, Distribuição e Status da lista de calendários no modo Nexus. */
export function getNexusListColumns(input: ListColumnsInput, t: Translate): NexusListColumns {
  const durations = input.multipleDuration?.length ? input.multipleDuration : [input.length];

  const distributionKeys: Partial<Record<SchedulingType, string>> = {
    [SchedulingType.ROUND_ROBIN]: "agenda_distribution_round_robin",
    [SchedulingType.COLLECTIVE]: "agenda_distribution_collective",
    [SchedulingType.MANAGED]: "agenda_distribution_managed",
  };
  const distributionKey = input.schedulingType ? distributionKeys[input.schedulingType] : undefined;

  return {
    group: input.groupName?.trim() || t("agenda_group_none"),
    duration: durations.map((minutes) => `${minutes}m`).join(" / "),
    distribution: t(distributionKey ?? "agenda_distribution_personal"),
    status: t(input.hidden ? "hidden" : "agenda_status_active"),
  };
}
