/**
 * Route-level tests for OAuth start/callback and middleware ordering. These use
 * the real Express router with a stub auth service, so no database or Google
 * network calls are needed.
 */
import cookieParser from "cookie-parser";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../src/config/env";
import type { Container } from "../src/container";
import { googleRedirectUri } from "../src/integrations/google-auth";
import { prisma } from "../src/lib/prisma";
import { redis } from "../src/lib/redis";
import { errorHandler, notFoundHandler } from "../src/middleware/error-handler";
import { buildRouter } from "../src/routes";

const { exchangeGoogleCodeMock } = vi.hoisted(() => ({ exchangeGoogleCodeMock: vi.fn() }));

vi.mock("../src/integrations/google-auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/integrations/google-auth")>();
  return {
    ...actual,
    exchangeGoogleCode: (...args: Parameters<typeof actual.exchangeGoogleCode>) => exchangeGoogleCodeMock(...args),
  };
});

const googleLogin = vi.fn();
const container = { auth: { googleLogin } } as unknown as Container;

const app = express();
app.use(cookieParser());
app.use("/api/v1", buildRouter(container));
app.use(notFoundHandler);
app.use(errorHandler);

const originalGoogle = {
  GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET: env.GOOGLE_CLIENT_SECRET,
};

function configureGoogle() {
  env.GOOGLE_CLIENT_ID = " test-client-id ";
  env.GOOGLE_CLIENT_SECRET = " test-client-secret ";
}

function cookiePairs(setCookie: string[] | undefined): string[] {
  return (setCookie ?? []).map((cookie) => cookie.split(";")[0]);
}

afterEach(() => {
  env.GOOGLE_CLIENT_ID = originalGoogle.GOOGLE_CLIENT_ID;
  env.GOOGLE_CLIENT_SECRET = originalGoogle.GOOGLE_CLIENT_SECRET;
  exchangeGoogleCodeMock.mockReset();
  googleLogin.mockReset();
});

afterAll(async () => {
  redis.disconnect();
  await prisma.$disconnect();
});

describe("Google OAuth routes", () => {
  it("redirects to an absolute frontend login URL when Google is not configured", async () => {
    env.GOOGLE_CLIENT_ID = undefined;
    env.GOOGLE_CLIENT_SECRET = undefined;

    const res = await request(app).get("/api/v1/auth/google").redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${env.FRONTEND_URL}/login?error=google_unconfigured`);
    expect(res.headers.location).not.toContain("%09");
    expect(new URL(res.headers.location).origin).toBe(env.FRONTEND_URL);
  });

  it("starts the flow with Google and sets state/next cookies on the OAuth path", async () => {
    configureGoogle();

    const res = await request(app).get("/api/v1/auth/google?next=%2Ftickets").redirects(0);
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location);
    expect(`${location.origin}${location.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(location.searchParams.get("client_id")).toBe("test-client-id");
    expect(location.searchParams.get("redirect_uri")).toBe(googleRedirectUri(env));
    expect(location.searchParams.get("scope")).toBe("openid email profile");
    expect(location.searchParams.get("state")).toBeTruthy();

    const setCookie = res.headers["set-cookie"] as unknown as string[];
    const stateCookie = setCookie.find((cookie) => cookie.startsWith("si_oauth_state="));
    const nextCookie = setCookie.find((cookie) => cookie.startsWith("si_oauth_next="));
    expect(stateCookie).toMatch(/HttpOnly/);
    expect(stateCookie).toMatch(/SameSite=Lax/);
    expect(stateCookie).toMatch(/Path=\/api\/v1\/auth\/google/);
    expect(nextCookie).toBeTruthy();
  });

  it("rejects a missing or mismatched OAuth state without exchanging a code", async () => {
    configureGoogle();

    const start = await request(app).get("/api/v1/auth/google").redirects(0);
    const state = new URL(start.headers.location).searchParams.get("state")!;
    const cookies = cookiePairs(start.headers["set-cookie"] as unknown as string[]).join("; ");

    const missing = await request(app).get("/api/v1/auth/google/callback?code=abc").redirects(0);
    expect(missing.status).toBe(302);
    expect(missing.headers.location).toBe(`${env.FRONTEND_URL}/login?error=google_state`);

    const mismatched = await request(app)
      .get("/api/v1/auth/google/callback?state=wrong&code=abc")
      .set("Cookie", cookies)
      .redirects(0);
    expect(mismatched.status).toBe(302);
    expect(mismatched.headers.location).toBe(`${env.FRONTEND_URL}/login?error=google_state`);
    expect(exchangeGoogleCodeMock).not.toHaveBeenCalled();
    expect(String(state)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("treats a callback without a code as a cancelled sign-in", async () => {
    configureGoogle();

    const start = await request(app).get("/api/v1/auth/google").redirects(0);
    const state = new URL(start.headers.location).searchParams.get("state")!;
    const cookies = cookiePairs(start.headers["set-cookie"] as unknown as string[]).join("; ");

    const res = await request(app)
      .get(`/api/v1/auth/google/callback?state=${state}`)
      .set("Cookie", cookies)
      .redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${env.FRONTEND_URL}/login?error=google_cancelled`);
    expect(exchangeGoogleCodeMock).not.toHaveBeenCalled();
  });

  it("signs the user in and redirects to the frontend after a successful callback", async () => {
    configureGoogle();
    exchangeGoogleCodeMock.mockResolvedValue({
      sub: "google-123",
      email: "person@example.com",
      emailVerified: true,
      name: "Person Example",
    });
    googleLogin.mockResolvedValue({ token: "session-token", user: { id: "u1" } });

    const start = await request(app).get("/api/v1/auth/google?next=%2Ftickets").redirects(0);
    const state = new URL(start.headers.location).searchParams.get("state")!;
    const cookies = cookiePairs(start.headers["set-cookie"] as unknown as string[]).join("; ");

    const res = await request(app)
      .get(`/api/v1/auth/google/callback?state=${state}&code=auth-code`)
      .set("Cookie", cookies)
      .redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${env.FRONTEND_URL}/tickets`);
    expect(exchangeGoogleCodeMock).toHaveBeenCalledWith(env, "auth-code");
    expect(googleLogin).toHaveBeenCalledWith(expect.objectContaining({ email: "person@example.com", emailVerified: true }));

    const setCookie = res.headers["set-cookie"] as unknown as string[];
    const sessionCookie = setCookie.find((cookie) => cookie.startsWith("si_token="));
    expect(sessionCookie).toMatch(/HttpOnly/);
    expect(sessionCookie).toMatch(/Path=\//);
    expect(sessionCookie).toContain("session-token");
    // The short-lived OAuth cookies are cleared on the callback.
    expect(setCookie.some((cookie) => cookie.startsWith("si_oauth_state=;"))).toBe(true);
  });

  it("ignores an off-site next destination", async () => {
    configureGoogle();
    exchangeGoogleCodeMock.mockResolvedValue({
      sub: "google-123",
      email: "person@example.com",
      emailVerified: true,
      name: "Person Example",
    });
    googleLogin.mockResolvedValue({ token: "session-token", user: { id: "u1" } });

    const start = await request(app).get("/api/v1/auth/google?next=%2F%2Fevil.example").redirects(0);
    const state = new URL(start.headers.location).searchParams.get("state")!;
    const cookies = cookiePairs(start.headers["set-cookie"] as unknown as string[]).join("; ");

    const res = await request(app)
      .get(`/api/v1/auth/google/callback?state=${state}&code=auth-code`)
      .set("Cookie", cookies)
      .redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${env.FRONTEND_URL}/dashboard`);
  });

  it("redirects back to login when the code exchange fails", async () => {
    configureGoogle();
    exchangeGoogleCodeMock.mockRejectedValue(new Error("google failed"));

    const start = await request(app).get("/api/v1/auth/google").redirects(0);
    const state = new URL(start.headers.location).searchParams.get("state")!;
    const cookies = cookiePairs(start.headers["set-cookie"] as unknown as string[]).join("; ");

    const res = await request(app)
      .get(`/api/v1/auth/google/callback?state=${state}&code=bad-code`)
      .set("Cookie", cookies)
      .redirects(0);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`${env.FRONTEND_URL}/login?error=google_failed`);
    expect(googleLogin).not.toHaveBeenCalled();
  });
});

describe("auth middleware ordering", () => {
  it("returns 404 (not 401) for unknown or malformed auth URLs", async () => {
    const unknown = await request(app).get("/api/v1/auth/does-not-exist");
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("NOT_FOUND");

    const malformed = await request(app).get("/api/v1/auth/google/%09https:/relay-ai-beta.vercel.app/login");
    expect(malformed.status).toBe(404);
    expect(malformed.body.error.code).toBe("NOT_FOUND");
  });

  it("still requires a session for protected routes", async () => {
    const res = await request(app).get("/api/v1/tickets");
    expect(res.status).toBe(401);
    expect(res.body.error).toEqual({ code: "UNAUTHORIZED", message: "Sign in to continue" });
  });
});
