import { SchedulingType } from "@calcom/prisma/enums";
import { describe, expect, it } from "vitest";

import { getNexusListColumns } from "./nexusListColumns";

const t = (key: string) => key;
const base = { hidden: false, length: 60, schedulingType: null, groupName: null };

describe("getNexusListColumns", () => {
  it("calendário pessoal e visível: sem grupo, pessoal, ativo", () => {
    expect(getNexusListColumns(base, t)).toEqual({
      group: "agenda_group_none",
      duration: "60m",
      distribution: "agenda_distribution_personal",
      status: "agenda_status_active",
    });
  });

  it("calendário de equipe em rodízio mostra o nome da equipe como grupo", () => {
    const columns = getNexusListColumns(
      { ...base, schedulingType: SchedulingType.ROUND_ROBIN, groupName: " Vendas " },
      t
    );
    expect(columns.group).toBe("Vendas");
    expect(columns.distribution).toBe("agenda_distribution_round_robin");
  });

  it("coletivo, gerenciado e oculto", () => {
    expect(getNexusListColumns({ ...base, schedulingType: SchedulingType.COLLECTIVE }, t).distribution).toBe(
      "agenda_distribution_collective"
    );
    expect(getNexusListColumns({ ...base, schedulingType: SchedulingType.MANAGED }, t).distribution).toBe(
      "agenda_distribution_managed"
    );
    expect(getNexusListColumns({ ...base, hidden: true }, t).status).toBe("hidden");
  });

  it("várias durações aparecem todas", () => {
    expect(getNexusListColumns({ ...base, multipleDuration: [15, 30] }, t).duration).toBe("15m / 30m");
  });
});
