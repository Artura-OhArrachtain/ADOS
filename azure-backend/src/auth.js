"use strict";

const { SyncError } = require("./task-state");

async function verifyAccessToken(token, { tenant, audience }, key) {
  const jose = await import("jose");
  let claims;
  try {
    ({ payload: claims } = await jose.jwtVerify(token, key, {
      issuer: `https://${tenant}.ciamlogin.com/${tenant}/v2.0`,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "tid", "oid", "scp"]
    }));
  } catch (error) {
    if (error instanceof jose.errors.JOSEError) throw new SyncError(401, "Your sign-in has expired or is invalid.");
    throw error;
  }
  if (claims.tid !== tenant || typeof claims.oid !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claims.oid) ||
      typeof claims.scp !== "string" || !claims.scp.split(" ").includes("access_as_user")) {
    throw new SyncError(403, "This account cannot synchronize tasks.");
  }
  return claims.oid;
}

module.exports = { verifyAccessToken };
