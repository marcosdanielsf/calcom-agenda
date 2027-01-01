import process from "node:process";
import prisma from "@calcom/prisma";

// Once installed, the database guards remain authoritative even when creation
// is paused. Existing records must still be shown, enforced and removable.
let installed = false;
export async function hasTimeBlocks() {
  if (installed || process.env.NEXUS_TIME_BLOCKS_ENABLED === "1") return true;
  const result = await prisma.$queryRaw<
    { present: boolean }[]
  >`SELECT to_regclass('public."NexusTimeBlock"') IS NOT NULL AS present`;
  installed = result?.[0]?.present === true;
  return installed;
}
