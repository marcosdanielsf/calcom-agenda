import { WEBAPP_URL, WEBAPP_URL_FOR_OAUTH } from "@calcom/lib/constants";
import { getSafeRedirectUrl } from "@calcom/lib/getSafeRedirectUrl";
import type { NextApiRequest, NextApiResponse } from "next";
import getAppKeysFromSlug from "../../_utils/getAppKeysFromSlug";
import getInstalledAppPath from "../../_utils/getInstalledAppPath";
import createOAuthAppCredential from "../../_utils/oauth/createOAuthAppCredential";
import { decodeOAuthState } from "../../_utils/oauth/decodeOAuthState";
import { OFFICE365_VIDEO_SCOPES } from "./add";

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  const { code } = req.query;
  const state = decodeOAuthState(req);
  // The session can change while consent is open in a separate tab.
  if (!state) {
    return res.status(403).json({ message: "Volte à Agenda e reinicie a conexão na conta correta." });
  }

  if (typeof code !== "string") {
    if (state?.onErrorReturnTo || state?.returnTo) {
      res.redirect(
        getSafeRedirectUrl(state.onErrorReturnTo) ??
          getSafeRedirectUrl(state?.returnTo) ??
          `${WEBAPP_URL}/apps/installed`
      );
      return;
    }
    res.status(400).json({ message: "Autorização cancelada. Volte à Agenda para tentar novamente." });
    return;
  }

  let clientId = "";
  let clientSecret = "";
  const appKeys = await getAppKeysFromSlug("msteams");
  if (typeof appKeys.client_id === "string") clientId = appKeys.client_id;
  if (typeof appKeys.client_secret === "string") clientSecret = appKeys.client_secret;
  if (!clientId || !clientSecret)
    return res.status(400).json({ message: "Conexão indisponível. Consulte o administrador da conta." });

  const toUrlEncoded = (payload: Record<string, string>) =>
    Object.keys(payload)
      .map((key) => `${key}=${encodeURIComponent(payload[key])}`)
      .join("&");

  const body = toUrlEncoded({
    client_id: clientId,
    grant_type: "authorization_code",
    code,
    scope: OFFICE365_VIDEO_SCOPES.join(" "),
    redirect_uri: `${WEBAPP_URL_FOR_OAUTH}/api/integrations/office365video/callback`,
    client_secret: clientSecret,
  });

  const response = await fetch("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
    },
    body,
  });

  const responseBody = await response.json().catch(() => null);
  if (
    !response.ok ||
    !responseBody ||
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

  // The profile is optional when the grant only covers meetings.
  const graphUser = await fetch("https://graph.microsoft.com/v1.0/me", {
    headers: { Authorization: `Bearer ${responseBody.access_token}` },
    signal: AbortSignal.timeout(5000),
  })
    .then((response) => (response.ok ? response.json() : null))
    .catch(() => null);
  const email = graphUser?.mail ?? graphUser?.userPrincipalName;
  if (typeof email === "string" && email.trim()) responseBody.email = email;
  responseBody.expiry_date = Math.round(+new Date() / 1000 + responseBody.expires_in); // set expiry date in seconds
  delete responseBody.expires_in;

  await createOAuthAppCredential({ appId: "msteams", type: "office365_video" }, responseBody, req);

  return res.redirect(
    getSafeRedirectUrl(state?.returnTo) ?? getInstalledAppPath({ variant: "conferencing", slug: "msteams" })
  );
}
