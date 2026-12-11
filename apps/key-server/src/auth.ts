import { hkdfSync, randomBytes } from "node:crypto";
import { OAuth2Client } from "google-auth-library";
import { SignJWT, jwtVerify } from "jose";
import type { PrismaClient } from "@prisma/client";
import { digest } from "./secrets.js";

export type Identity = { id: string; email: string };
export type VerifyGoogle = (token: string) => Promise<Identity>;

export function googleVerifier(clientId: string): VerifyGoogle {
  const client = new OAuth2Client(clientId);
  return async token => {
    const ticket = await client.verifyIdToken({ idToken: token, audience: clientId });
    const identity = ticket.getPayload();
    if (!identity?.sub || !identity.email_verified || !identity.email) throw new Error("Unverified identity");
    return { id: "google:" + identity.sub, email: identity.email };
  };
}

export function sessions(kek: Buffer) {
  const key = new Uint8Array(hkdfSync("sha256", kek, "", "ExpireLock owner JWT v1", 32));
  return {
    issue: (owner: string) => new SignJWT({}).setProtectedHeader({ alg: "HS256" })
      .setSubject(owner).setAudience("owner").setIssuer("expirelock").setIssuedAt().setExpirationTime("1h").sign(key),
    async verify(token: string) {
      const { payload } = await jwtVerify(token, key, {
        algorithms: ["HS256"], audience: "owner", issuer: "expirelock", requiredClaims: ["exp", "sub"]
      });
      return payload.sub!;
    }
  };
}

export async function connectorToken(db: PrismaClient, owner: string) {
  const token = "elc_" + randomBytes(32).toString("base64url");
  await db.user.update({ where: { id: owner }, data: { connectorHash: digest(token).toString("hex") } });
  return token;
}
