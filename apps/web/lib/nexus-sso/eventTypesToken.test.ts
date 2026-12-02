// @vitest-environment node
import { generateKeyPair, SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { NEXUS_AGENDA_IA_AUDIENCE, NEXUS_SSO_ISSUER } from "./config";
import { verifyNexusEventTypesToken } from "./eventTypes";

const bodyHash = "a".repeat(64);

async function token(claims: Record<string, unknown>) {
  const { privateKey, publicKey } = await generateKeyPair("EdDSA");
  const jwt = await new SignJWT({
    email: "agenda@example.com",
    bsh: bodyHash,
    ...claims,
  })
    .setProtectedHeader({ alg: "EdDSA" })
    .setIssuer(NEXUS_SSO_ISSUER)
    .setAudience(NEXUS_AGENDA_IA_AUDIENCE)
    .setSubject("professional:location")
    .setJti("request-12345678")
    .setIssuedAt(1_800_000_000)
    .setExpirationTime(1_800_000_060)
    .sign(privateKey);
  return { jwt, publicKey };
}

describe("escopo do token servidor a servidor da Agenda", () => {
  it("aceita os claims canonicos tenant_id e location_id", async () => {
    const signed = await token({ tenant_id: "tenant-1", location_id: "location-1" });
    await expect(
      verifyNexusEventTypesToken(signed.jwt, signed.publicKey, bodyHash, NEXUS_AGENDA_IA_AUDIENCE, true)
    ).resolves.toMatchObject({ tenantId: "tenant-1", workspaceKey: "location-1" });
  });

  it("preserva compatibilidade com claims camelCase e recusa escopo parcial", async () => {
    const legacy = await token({ tenantId: "tenant-1", workspaceKey: "location-1" });
    await expect(
      verifyNexusEventTypesToken(legacy.jwt, legacy.publicKey, bodyHash, NEXUS_AGENDA_IA_AUDIENCE, true)
    ).resolves.toMatchObject({ tenantId: "tenant-1", workspaceKey: "location-1" });

    const partial = await token({ tenant_id: "tenant-1" });
    await expect(
      verifyNexusEventTypesToken(partial.jwt, partial.publicKey, bodyHash, NEXUS_AGENDA_IA_AUDIENCE, true)
    ).rejects.toThrow("scope");
  });
});
