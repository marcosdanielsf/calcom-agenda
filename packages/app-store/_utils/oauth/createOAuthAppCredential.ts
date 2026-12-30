import { HttpError } from "@calcom/lib/http-error";
import prisma from "@calcom/prisma";
import type { NextApiRequest } from "next";
import { decodeOAuthState } from "../oauth/decodeOAuthState";
import { throwIfNotHaveAdminAccessToTeam } from "../throwIfNotHaveAdminAccessToTeam";

/**
 * This function is used to create app credentials for either a user or a team
 *
 * @param appData information about the app
 * @param appData.type the app slug
 * @param appData.appId the app slug
 * @param key the keys for the app's credentials
 * @param req the request object from the API call. Used to determine if the credential belongs to a user or a team
 */
const createOAuthAppCredential = async (
  appData: { type: string; appId: string },
  key: unknown,
  req: NextApiRequest
) => {
  const userId = req.session?.user.id;
  if (!userId) {
    throw new HttpError({ statusCode: 401, message: "You must be logged in to do this" });
  }
  // For OAuth flows, see if a teamId was passed through the state
  const state = decodeOAuthState(req);

  if (state?.teamId) {
    // Check that the user belongs to the team
    await throwIfNotHaveAdminAccessToTeam({ teamId: state?.teamId ?? null, userId });

    return await prisma.credential.create({
      data: {
        type: appData.type,
        key: key || {},
        teamId: state.teamId,
        appId: appData.appId,
      },
    });
  }

  // Conferencing uses one personal credential. Keep its ID and booking references
  // on reconnect. A failed authorization must never remove the previous login.
  if (
    (appData.appId === "zoom" && appData.type === "zoom_video") ||
    (appData.appId === "msteams" && appData.type === "office365_video")
  ) {
    const where = {
      userId,
      appId: appData.appId,
      type: appData.type,
      teamId: null,
      delegationCredentialId: null,
    };
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"agenda-login:" + appData.appId + ":" + userId}, 0))::text`;
      const existing = await tx.credential.findFirst({ where, select: { id: true }, orderBy: { id: "asc" } });
      if (!existing) return tx.credential.create({ data: { ...where, key: key || {} } });
      return tx.credential.update({
        where: { id: existing.id, ...where },
        data: { key: key || {}, invalid: false },
      });
    });
  }

  return await prisma.credential.create({
    data: {
      type: appData.type,
      key: key || {},
      userId,
      appId: appData.appId,
    },
  });
};

export default createOAuthAppCredential;
