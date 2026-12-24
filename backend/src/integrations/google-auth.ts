import type { Env } from "../config/env";
import { logger } from "../config/logger";
import { UnauthorizedError } from "../utils/errors";

export interface GoogleProfile {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
}

type GoogleConfig = Pick<Env, "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET" | "GOOGLE_REDIRECT_URI" | "FRONTEND_URL" | "PORT">;

interface GoogleIdTokenClaims {
  sub?: string;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
  aud?: string | string[];
  iss?: string;
  exp?: number;
}

const clean = (value: string | null | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
};

export const googleConfigured = (cfg: Partial<GoogleConfig>): boolean =>
  Boolean(clean(cfg.GOOGLE_CLIENT_ID) && clean(cfg.GOOGLE_CLIENT_SECRET));

/**
 * Callback URI registered with Google. The production callback must live on the
 * public frontend origin (`https://<frontend>/api/v1/auth/google/callback`) so
 * Next.js proxies it and the session cookie is stored for the frontend domain.
 * If GOOGLE_REDIRECT_URI is omitted on a deployed frontend URL we derive that
 * value; local development keeps the backend localhost callback.
 */
export const googleRedirectUri = (cfg: GoogleConfig): string => {
  const explicit = clean(cfg.GOOGLE_REDIRECT_URI);
  if (explicit) return explicit;

  const frontend = clean(cfg.FRONTEND_URL);
  if (frontend) {
    try {
      const url = new URL(frontend);
      const localHosts = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
      if (!localHosts.has(url.hostname) && (url.protocol === "https:" || url.protocol === "http:")) {
        return `${url.origin}/api/v1/auth/google/callback`;
      }
    } catch {
      // Fall through to the local development callback.
    }
  }
  return `http://localhost:${cfg.PORT}/api/v1/auth/google/callback`;
};

/** Authorization-code URL. The `state` parameter is verified on callback (CSRF). */
export function googleAuthUrl(cfg: GoogleConfig, state: string): string {
  const clientId = clean(cfg.GOOGLE_CLIENT_ID);
  if (!clientId || !clean(cfg.GOOGLE_CLIENT_SECRET)) throw new Error("Google OAuth is not configured");
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: googleRedirectUri(cfg),
    response_type: "code",
    scope: "openid email profile",
    state,
    prompt: "select_account",
    access_type: "online",
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

/** Exchanges the authorization code for an ID token, then reads the verified profile. */
export async function exchangeGoogleCode(cfg: GoogleConfig, code: string): Promise<GoogleProfile> {
  const clientId = clean(cfg.GOOGLE_CLIENT_ID);
  const clientSecret = clean(cfg.GOOGLE_CLIENT_SECRET);
  if (!clientId || !clientSecret) throw new UnauthorizedError("Google sign-in is not configured");
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: googleRedirectUri(cfg),
    grant_type: "authorization_code",
  });

  let idToken: string;
  try {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      // Log only Google's error code/description (never the code, secret or tokens)
      // so Render logs explain redirect_uri_mismatch / invalid_client failures.
      const payload = (await res.json().catch(() => null)) as { error?: unknown; error_description?: unknown } | null;
      logger.warn(
        {
          status: res.status,
          googleError: typeof payload?.error === "string" ? payload.error : undefined,
          googleDescription: typeof payload?.error_description === "string" ? payload.error_description : undefined,
        },
        "Google token exchange failed",
      );
      throw new Error(`token endpoint returned ${res.status}`);
    }
    const json = (await res.json()) as { id_token?: string };
    if (!json.id_token) throw new Error("token response had no id_token");
    idToken = json.id_token;
  } catch {
    throw new UnauthorizedError("Google sign-in failed. Please try again.");
  }

  const claims = decodeIdToken(idToken);
  const issuerOk = claims.iss === "https://accounts.google.com" || claims.iss === "accounts.google.com";
  // The token came straight from Google over TLS; still verify it was minted for this app and is current.
  const audiences = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
  const audienceOk = audiences.includes(clientId);
  const notExpired = typeof claims.exp === "number" && claims.exp > Math.floor(Date.now() / 1000);
  if (!issuerOk || !audienceOk || !notExpired) throw new UnauthorizedError("Google sign-in failed. Please try again.");
  const email = claims.email?.trim();
  if (!claims.sub || !email) throw new UnauthorizedError("Google did not return an email address");
  return {
    sub: claims.sub,
    email,
    emailVerified: claims.email_verified === true || claims.email_verified === "true",
    name: typeof claims.name === "string" && claims.name.trim() ? claims.name.trim() : email.split("@")[0],
  };
}

/** Reads the claims from Google's signed ID token. The token arrives over TLS directly from Google. */
export function decodeIdToken(idToken: string): GoogleIdTokenClaims {
  const part = idToken.split(".")[1];
  if (!part) return {};
  try {
    const json = Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return JSON.parse(json) as GoogleIdTokenClaims;
  } catch {
    return {};
  }
}
