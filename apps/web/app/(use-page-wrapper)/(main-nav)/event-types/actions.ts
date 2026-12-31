"use server";

import { getServerSession } from "@calcom/features/auth/lib/getServerSession";
import { buildLegacyRequest } from "@lib/buildLegacyCtx";
import { requestCalendarDraft } from "@lib/nexus-sso/eventTypes";
import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";

export async function suggestMeeting(request: string) {
  const session = await getServerSession({ req: buildLegacyRequest(await headers(), await cookies()) });
  if (!session?.user?.id) return { error: "agenda_ai_session" } as const;
  return requestCalendarDraft(session.user.id, request);
}

export async function revalidateEventTypesList() {
  revalidatePath("/event-types");
}
