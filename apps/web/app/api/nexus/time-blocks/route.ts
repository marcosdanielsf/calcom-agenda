import { randomUUID } from "node:crypto";
import process from "node:process";
import { getServerSession } from "@calcom/features/auth/lib/getServerSession";
import { hasTimeBlocks } from "@calcom/features/busyTimes/services/timeBlocks";
import { WEBAPP_URL } from "@calcom/lib/constants";
import prisma from "@calcom/prisma";
import { buildLegacyRequest } from "@lib/buildLegacyCtx";
import { NEXUS_SSO_PROVIDER } from "@lib/nexus-sso/config";
import { cookies, headers } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";

const dates = { start: z.string().datetime(), end: z.string().datetime() };
const recordKey = { id: z.string().uuid(), version: z.number().int().positive() };
const fields = { ...dates, title: z.string().trim().min(1).max(160) };
const input = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list"), ...dates }).strict(),
  z.object({ action: z.literal("create"), ...fields }).strict(),
  z.object({ action: z.literal("edit"), ...recordKey, ...fields }).strict(),
  z.object({ action: z.literal("remove"), ...recordKey }).strict(),
]);
const reply = (body: object, status = 200) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(request: Request) {
  // Ligado por padrão: sem a tabela a rota já responde 404; "0" pausa só a criação.
  const canCreate = process.env.NEXUS_TIME_BLOCKS_ENABLED !== "0";
  if (
    request.headers.get("origin") !== new URL(WEBAPP_URL).origin ||
    request.headers.get("content-type") !== "application/json"
  )
    return reply({}, 403);
  const session = await getServerSession({ req: buildLegacyRequest(await headers(), await cookies()) });
  const userId = session?.user?.id;
  if (!userId || request.headers.get("x-agenda-owner") !== String(userId)) return reply({}, 401);
  const account = await prisma.account.findFirst({
    where: { userId, provider: NEXUS_SSO_PROVIDER, providerAccountId: { contains: ":" } },
    select: { id: true },
  });
  if (!account) return reply({}, 403);
  const parsed = input.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return reply({}, 400);
  const data = parsed.data;
  try {
    if (!(await hasTimeBlocks())) return reply({ disabled: true }, 404);
    if (!canCreate && data.action === "create") return reply({}, 403);
    if (data.action === "remove") {
      const count = await prisma.$executeRaw`DELETE FROM "NexusTimeBlock"
        WHERE id = ${data.id}::uuid AND "userId" = ${userId} AND version = ${data.version}`;
      return reply({}, count === 1 ? 200 : 409);
    }
    const start = new Date(data.start);
    const end = new Date(data.end);
    const length = end.getTime() - start.getTime();
    if (!(length > 0 && length <= 45 * 86400000)) return reply({}, 400);
    if (data.action === "list") {
      const blocks =
        await prisma.$queryRaw`SELECT id, version, title, "startTime" AS start, "endTime" AS "end"
        FROM "NexusTimeBlock" WHERE "userId" = ${userId} AND "startTime" < ${end} AND "endTime" > ${start}
        ORDER BY "startTime"`;
      return reply({ blocks, canCreate });
    }
    if (data.action === "edit") {
      const count = await prisma.$executeRaw`UPDATE "NexusTimeBlock" SET title = ${data.title},
        "startTime" = ${start}, "endTime" = ${end}, version = version + 1
        WHERE id = ${data.id}::uuid AND "userId" = ${userId} AND version = ${data.version}`;
      return reply({}, count === 1 ? 200 : 409);
    }
    await prisma.$executeRaw`INSERT INTO "NexusTimeBlock" (id, "userId", title, "startTime", "endTime")
      VALUES (${randomUUID()}::uuid, ${userId}, ${data.title}, ${start}, ${end})`;
    return reply({}, 201);
  } catch (error) {
    return reply({}, String(error).includes("nexus_time_conflict") ? 409 : 503);
  }
}
