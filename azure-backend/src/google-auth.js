"use strict";

const { OAuth2Client } = require("google-auth-library");

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Verify a Google ID token for the configured web OAuth client.
 *
 * @param {string} token - The ID token returned by Google Identity Services
 * @param {string} audience - The expected Google web client ID
 * @param {OAuth2Client} client - OAuth client (injectable for tests)
 * @returns {Promise<Object>} Verified Google claims and the ADOS account ID
 */
async function verifyGoogleIdToken(token, audience = process.env.GOOGLE_CLIENT_ID, client = new OAuth2Client()) {
  if (!token || typeof token !== "string") {
    throw new Error("Invalid or missing Google ID token.");
  }
  if (!audience || typeof audience !== "string") {
    throw new Error("Google sign-in is not configured.");
  }

  let payload;
  try {
    const ticket = await client.verifyIdToken({ idToken: token, audience });
    payload = ticket.getPayload();
  } catch {
    throw new Error("Google ID token verification failed.");
  }

  if (!payload || typeof payload.sub !== "string" || !ACCOUNT_ID_PATTERN.test(payload.sub)) {
    throw new Error("Google ID token verification failed.");
  }

  return {
    userId: payload.sub,
    accountId: `google-${payload.sub}`,
    email: typeof payload.email === "string" ? payload.email : null,
    verifiedEmail: payload.email_verified === true,
    name: typeof payload.name === "string" ? payload.name : null,
    givenName: typeof payload.given_name === "string" ? payload.given_name : null,
    familyName: typeof payload.family_name === "string" ? payload.family_name : null,
    picture: typeof payload.picture === "string" ? payload.picture : null,
    locale: typeof payload.locale === "string" ? payload.locale : null
  };
}

/**
 * Middleware to authenticate a Google ID token from an Express-style request.
 */
async function googleAuthMiddleware(req, res, next) {
  try {
    const userClaims = await verifyGoogleIdToken(req.body?.idToken);
    req.user = {
      id: userClaims.userId,
      email: userClaims.email,
      name: userClaims.name
    };
    next();
  } catch (error) {
    console.error("Google authentication error:", error);
    res.status(error.message === "Google sign-in is not configured." ? 500 : 401)
      .json({ error: error.message || "Authentication failed." });
  }
}

module.exports = { verifyGoogleIdToken, googleAuthMiddleware };
