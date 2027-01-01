import { defaultResponderForAppDir } from "app/api/defaultResponderForAppDir";
import { cookies, headers } from "next/headers";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { z } from "zod";

import { getServerSession } from "@calcom/features/auth/lib/getServerSession";
import { enrichUserWithDelegationCredentialsIncludeServiceAccountKey } from "@calcom/app-store/delegationCredential";
import {
  getCalendarCredentials,
  getConnectedCalendars,
} from "@calcom/features/calendars/lib/CalendarManager";
import { UserRepository } from "@calcom/features/users/repositories/UserRepository";
import { HttpError } from "@calcom/lib/http-error";
import notEmpty from "@calcom/lib/notEmpty";
import { SelectedCalendarRepository } from "@calcom/features/selectedCalendar/repositories/SelectedCalendarRepository";
import prisma from "@calcom/prisma";
import { credentialForCalendarServiceSelect } from "@calcom/prisma/selects/credential";

import { buildLegacyRequest } from "@lib/buildLegacyCtx";

const selectedCalendarSelectSchema = z.object({
  integration: z.string(),
  externalId: z.string(),
  credentialId: z.coerce
    .number()
    .int()
    .refine((id) => id !== 0),
  delegationCredentialId: z.string().nullish().default(null),
  eventTypeId: z.coerce.number().int().positive().nullish(),
});

async function authMiddleware() {
  const session = await getServerSession({ req: buildLegacyRequest(await headers(), await cookies()) });

  if (!session?.user?.id) {
    throw new HttpError({ statusCode: 401, message: "Not authenticated" });
  }

  const userRepo = new UserRepository(prisma);
  const userWithCredentials = await userRepo.findUserWithCredentials({
    id: session.user.id,
  });

  if (!userWithCredentials) {
    throw new HttpError({ statusCode: 401, message: "Not authenticated" });
  }

  return userWithCredentials;
}

async function authorizeSelection(userId: number, input: z.infer<typeof selectedCalendarSelectSchema>) {
  if (
    input.eventTypeId &&
    !(await prisma.eventType.findFirst({
      where: { id: input.eventTypeId, userId },
      select: { id: true },
    }))
  )
    throw new HttpError({ statusCode: 403, message: "Calendar unavailable" });

  const actor = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, credentials: { select: credentialForCalendarServiceSelect } },
  });
  if (!actor) throw new HttpError({ statusCode: 403, message: "Calendar unavailable" });
  try {
    const { credentials } = await enrichUserWithDelegationCredentialsIncludeServiceAccountKey({
      user: actor,
    });
    const candidates = getCalendarCredentials(credentials).filter(
      ({ credential }) =>
        credential.id === input.credentialId &&
        credential.invalid !== true &&
        (credential.delegatedToId ?? null) === input.delegationCredentialId
    );
    if (!candidates.length) throw new Error("Credential unavailable");
    const { connectedCalendars } = await getConnectedCalendars(candidates, []);
    if (
      connectedCalendars.some(
        ({ integration: provider, calendars }) =>
          provider.type === input.integration &&
          calendars?.some(
            (calendar) =>
              calendar.externalId === input.externalId &&
              calendar.integration === input.integration &&
              calendar.credentialId === input.credentialId &&
              calendar.delegationCredentialId === input.delegationCredentialId
          )
      )
    )
      return;
  } catch {
    /* A origem não confirmou o calendário: nenhuma seleção é gravada. */
  }
  throw new HttpError({ statusCode: 403, message: "Calendar unavailable" });
}

// TODO: It doesn't seem to be used from within the app. It is possible that someone outside Socialfy Agenda is using this GET endpoint
async function getHandler() {
  const user = await authMiddleware();

  const selectedCalendarIds = await SelectedCalendarRepository.findMany({
    where: { userId: user.id },
    select: { externalId: true },
  });
  // get user's credentials + their connected integrations
  const calendarCredentials = getCalendarCredentials(user.credentials);
  // get all the connected integrations' calendars (from third party)
  const { connectedCalendars } = await getConnectedCalendars(
    calendarCredentials,
    user.userLevelSelectedCalendars
  );

  const calendars = connectedCalendars.flatMap((c) => c.calendars).filter(notEmpty);
  const selectableCalendars = calendars.map((cal) => {
    return { selected: selectedCalendarIds.findIndex((s) => s.externalId === cal.externalId) > -1, ...cal };
  });

  return NextResponse.json(selectableCalendars);
}

async function postHandler(req: NextRequest) {
  const user = await authMiddleware();

  const body = await req.json();
  const { integration, externalId, credentialId, eventTypeId, delegationCredentialId } =
    selectedCalendarSelectSchema.parse(body);
  await authorizeSelection(user.id, {
    integration,
    externalId,
    credentialId,
    eventTypeId,
    delegationCredentialId,
  });

  const saved = await SelectedCalendarRepository.upsert({
    userId: user.id,
    integration,
    externalId,
    credentialId,
    delegationCredentialId,
    eventTypeId: eventTypeId ?? null,
  });

  return NextResponse.json({ selected: saved.userId === user.id && saved.externalId === externalId });
}

async function deleteHandler(req: NextRequest) {
  const user = await authMiddleware();
  const searchParams = Object.fromEntries(req.nextUrl.searchParams.entries());

  const { integration, externalId, eventTypeId, credentialId, delegationCredentialId } =
    selectedCalendarSelectSchema.parse(searchParams);
  const where = {
    userId: user.id,
    externalId,
    integration,
    eventTypeId: eventTypeId ?? null,
    credentialId: credentialId > 0 ? credentialId : null,
    delegationCredentialId,
  };
  const removed = await SelectedCalendarRepository.removeSelection(where);
  if (!removed) throw new HttpError({ statusCode: 404, message: "Calendar selection not found" });
  return NextResponse.json({ selected: false, removed });
}

export const POST = defaultResponderForAppDir(postHandler);
export const DELETE = defaultResponderForAppDir(deleteHandler);
export const GET = defaultResponderForAppDir(getHandler);
