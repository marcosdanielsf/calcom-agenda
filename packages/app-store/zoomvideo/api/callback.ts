import { WEBAPP_URL_FOR_OAUTH } from "@calcom/lib/constants";
import { getSafeRedirectUrl } from "@calcom/lib/getSafeRedirectUrl";
import type { NextApiRequest, NextApiResponse } from "next";
import getInstalledAppPath from "../../_utils/getInstalledAppPath";
import createOAuthAppCredential from "../../_utils/oauth/createOAuthAppCredential";
import { decodeOAuthState } from "../../_utils/oauth/decodeOAuthState";
import { getZoomAppKeys } from "../lib";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const state = decodeOAuthState(req);
  // The session can change while consent is open in a separate tab.
  if (!state) {
    return res.status(403).json({ message: "Volte à Agenda e reinicie a conexão na conta correta." });
  }
  const { code } = req.query;
  if (typeof code !== "string" || !code)
    return res.status(400).json({ message: "Autorização cancelada. Volte à Agenda para tentar novamente." });
  const { client_id, client_secret } = await getZoomAppKeys();

  const redirectUri = encodeURI(`${WEBAPP_URL_FOR_OAUTH}/api/integrations/zoomvideo/callback`);
  const authHeader = `Basic ${Buffer.from(`${client_id}:${client_secret}`).toString("base64")}`;
  const result = await fetch(
    `https://zoom.us/oauth/token?${new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri })}`,
    {
      method: "POST",
      headers: {
        Authorization: authHeader,
      },
    }
  );

  const responseBody = await result.json().catch(() => null);
  if (
    !result.ok ||
    !responseBody ||
    responseBody.error ||
    typeof responseBody.access_token !== "string" ||
    !responseBody.access_token.trim() ||
    typeof responseBody.refresh_token !== "string" ||
    !responseBody.refresh_token.trim() ||
    !Number.isFinite(responseBody.expires_in) ||
    responseBody.expires_in <= 0
  ) {
    return res
      .status(400)
      .json({ message: "Não foi possível autorizar a conexão. Volte à Agenda para tentar novamente." });
  }

  responseBody.expiry_date = Math.round(Date.now() + responseBody.expires_in * 1000);
  delete responseBody.expires_in;

  await createOAuthAppCredential({ appId: "zoom", type: "zoom_video" }, responseBody, req);

  res.redirect(
    getSafeRedirectUrl(state?.returnTo) ?? getInstalledAppPath({ variant: "conferencing", slug: "zoom" })
  );
}
