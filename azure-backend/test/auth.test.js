"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { verifyAccessToken } = require("../src/auth");

test("accepts only signed, unexpired tokens for the task API and tenant", async () => {
  const { generateKeyPair, SignJWT } = await import("jose");
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const tenant = "8c8b6806-8fd0-4d14-9d1b-d75bd19db727";
  const audience = "api-client";
  const oid = "de305d54-75b4-431b-adb2-eb6b9e546014";
  const claims = { tid: tenant, oid, scp: "access_as_user" };
  const issuer = `https://${tenant}.ciamlogin.com/${tenant}/v2.0`;
  const makeToken = (payload, options = {}) => {
    const jwt = new SignJWT(payload).setProtectedHeader({ alg: "RS256" })
      .setIssuer(options.issuer || issuer).setAudience(options.audience || audience).setIssuedAt();
    if (!options.noExpiry) jwt.setExpirationTime(options.expiry || "1h");
    return jwt.sign(privateKey);
  };
  const verify = (token) => verifyAccessToken(token, { tenant, audience }, publicKey);
  assert.equal(await verify(await makeToken(claims)), oid);
  for (const token of [
    await makeToken(claims, { noExpiry: true }),
    await makeToken(claims, { expiry: "1 second ago" }),
    await makeToken(claims, { audience: "other-api" }),
    await makeToken(claims, { issuer: "https://example.com" })
  ]) {
    await assert.rejects(verify(token), (error) => error.status === 401);
  }
  for (const payload of [
    { ...claims, tid: "another-tenant" },
    { ...claims, scp: "other_scope" },
    { ...claims, oid: "not-an-object-id" }
  ]) {
    await assert.rejects(verify(await makeToken(payload)), (error) => error.status === 403);
  }
});
