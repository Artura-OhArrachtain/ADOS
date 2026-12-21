"use strict";

const { verifyIdToken } = require("google-auth-library");

/**
 * Verify a Google ID token and return user claims.
 * The token should be sent from the client (GIS credential).
 *
 * @param {string} token - The Google ID token JWT
 * @returns {Promise<Object>} User claims including payload with userId, email, etc.
 */
async function verifyGoogleIdToken(token) {
  if (!token || typeof token !== "string") {
    throw new Error("Invalid or missing Google ID token");
  }

  try {
    const ticket = await verifyIdToken(token);
    const payload = ticket.getPayload();

    // Extract essential user information
    const userId = payload.sub; // Google user ID
    const email = payload.email;
    const verifiedEmail = payload.email_verified;
    const name = payload.name;
    const givenName = payload.given_name;
    const familyName = payload.family_name;
    const picture = payload.picture;
    const locale = payload.locale;

    return {
      userId,
      email,
      verifiedEmail,
      name,
      givenName,
      familyName,
      picture,
      locale,
      // Additional claims from the token
      iss: payload.iss,
      aud: payload.aud,
      iat: payload.iat,
      exp: payload.exp,
    };
  } catch (error) {
    throw new Error(`Google ID token verification failed: ${error.message}`);
  }
}

/**
 * Middleware to authenticate Google ID token from request body.
 * Expects JSON body with `idToken` field containing the GIS credential.
 *
 * @param {Object} req - Azure Functions request object
 * @param {Object} res - Azure Functions response object
 * @param {Function} next - Next middleware function
 */
async function googleAuthMiddleware(req, res, next) {
  try {
    const { idToken } = req.body;

    if (!idToken) {
      res.status(401).json({ error: "Missing Google ID token" });
      return;
    }

    const userClaims = await verifyGoogleIdToken(idToken);

    // Attach user claims to request for downstream use
    req.user = {
      id: userClaims.userId,
      email: userClaims.email,
      name: userClaims.name,
    };

    next();
  } catch (error) {
    console.error("Google authentication error:", error);
    res.status(401).json({ error: error.message || "Authentication failed" });
  }
}

module.exports = { verifyGoogleIdToken, googleAuthMiddleware };