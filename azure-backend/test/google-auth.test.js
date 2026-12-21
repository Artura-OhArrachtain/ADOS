"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { verifyGoogleIdToken } = require("../src/google-auth");

test("Google ID tokens are verified for the configured audience and receive a separate ADOS account scope", async () => {
  let verificationOptions;
  const client = {
    async verifyIdToken(options) {
      verificationOptions = options;
      return {
        getPayload: () => ({
          sub: "123456789012345678901",
          email: "person@example.com",
          email_verified: true,
          name: "Example Person"
        })
      };
    }
  };

  const claims = await verifyGoogleIdToken("signed-google-id-token", "web-client-id", client);

  assert.deepEqual(verificationOptions, {
    idToken: "signed-google-id-token",
    audience: "web-client-id"
  });
  assert.equal(claims.userId, "123456789012345678901");
  assert.equal(claims.accountId, "google-123456789012345678901");
  assert.equal(claims.email, "person@example.com");
  assert.equal(claims.verifiedEmail, true);
});

test("Google ID token verification rejects missing tokens, audience, and invalid claims", async () => {
  await assert.rejects(verifyGoogleIdToken("", "web-client-id"), /Invalid or missing/);
  await assert.rejects(verifyGoogleIdToken("signed-token", ""), /not configured/);
  await assert.rejects(verifyGoogleIdToken("not-a-jwt", "web-client-id"), /verification failed/);
  await assert.rejects(
    verifyGoogleIdToken("signed-token", "web-client-id", {
      async verifyIdToken() { throw new Error("invalid signature"); }
    }),
    /verification failed/
  );
  await assert.rejects(
    verifyGoogleIdToken("signed-token", "web-client-id", {
      async verifyIdToken() { return { getPayload: () => ({ sub: "bad subject" }) }; }
    }),
    /verification failed/
  );
});
