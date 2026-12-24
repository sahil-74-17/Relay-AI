import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthService } from "../src/services/auth.service";
import type { UserRepository } from "../src/repositories/user.repository";
import {
  exchangeGoogleCode,
  googleAuthUrl,
  googleConfigured,
  googleRedirectUri,
  type GoogleProfile,
} from "../src/integrations/google-auth";
import { safeNextPath } from "../src/utils/safe-redirect";

const profile = (overrides: Partial<GoogleProfile> = {}): GoogleProfile => ({
  sub: "google-123",
  email: "person@example.com",
  emailVerified: true,
  name: "Person Example",
  ...overrides,
});

const staff = {
  id: "u1",
  email: "agent@demo.com",
  name: "Agent",
  role: "AGENT" as const,
  isActive: true,
  passwordHash: "existing-hash",
  teamId: null,
  createdAt: new Date(),
};

function repo(overrides: Partial<Record<keyof UserRepository, unknown>> = {}) {
  return {
    findByEmail: vi.fn(),
    findById: vi.fn(),
    create: vi.fn(),
    ...overrides,
  } as unknown as UserRepository;
}

describe("Google sign-in account handling", () => {
  it("matches an existing account by email and keeps its role and team", async () => {
    const users = repo({
      findByEmail: vi.fn().mockResolvedValue(staff),
      findById: vi.fn().mockResolvedValue({ ...staff, passwordHash: undefined }),
    });
    const result = await new AuthService(users).googleLogin(profile({ email: "AGENT@demo.com" }));
    expect(result.user.role).toBe("AGENT");
    expect(typeof result.token).toBe("string");
    expect(users.create).not.toHaveBeenCalled();
  });

  it("creates a normal customer account for a new verified email", async () => {
    const users = repo({
      findByEmail: vi.fn().mockResolvedValue(null),
      create: vi.fn().mockImplementation(async (data: Record<string, unknown>) => ({ ...staff, ...data, id: "u2", role: "USER" })),
      findById: vi.fn().mockResolvedValue({ ...staff, id: "u2", email: "new@example.com", role: "USER" }),
    });
    const result = await new AuthService(users).googleLogin(profile({ email: "New@Example.com" }));
    expect(result.user.role).toBe("USER");
    expect(users.create).toHaveBeenCalledWith(
      expect.objectContaining({ email: "new@example.com", name: "Person Example", role: "USER" }),
    );
    // A random placeholder password is stored: Google users never use password login.
    const created = (users.create as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(created.passwordHash).not.toBe("existing-hash");
    expect(created.passwordHash).toMatch(/^\$2[aby]\$/);
  });

  it("rejects unverified Google emails and deactivated accounts", async () => {
    await expect(new AuthService(repo()).googleLogin(profile({ emailVerified: false }))).rejects.toThrow(/verify/i);
    const users = repo({ findByEmail: vi.fn().mockResolvedValue({ ...staff, isActive: false }) });
    await expect(new AuthService(users).googleLogin(profile({ email: "agent@demo.com" }))).rejects.toThrow(/deactivated/i);
  });
});

describe("Google OAuth configuration", () => {
  const cfg = {
    GOOGLE_CLIENT_ID: "client-id.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "client-secret",
    GOOGLE_REDIRECT_URI: undefined,
    FRONTEND_URL: "https://relay-ai-beta.vercel.app",
    PORT: 4000,
  };

  it("treats blank or whitespace-padded credentials as trimmed and configured", () => {
    expect(googleConfigured({ GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" })).toBe(false);
    expect(googleConfigured({ GOOGLE_CLIENT_ID: "   ", GOOGLE_CLIENT_SECRET: "secret" })).toBe(false);
    expect(googleConfigured({ GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "   " })).toBe(false);
    expect(googleConfigured({ GOOGLE_CLIENT_ID: " id ", GOOGLE_CLIENT_SECRET: " secret " })).toBe(true);
  });

  it("derives the production callback on the frontend origin and keeps localhost locally", () => {
    expect(googleRedirectUri(cfg)).toBe("https://relay-ai-beta.vercel.app/api/v1/auth/google/callback");
    expect(
      googleRedirectUri({
        ...cfg,
        GOOGLE_REDIRECT_URI: "  https://relay-ai-beta.vercel.app/api/v1/auth/google/callback \n",
      }),
    ).toBe("https://relay-ai-beta.vercel.app/api/v1/auth/google/callback");
    expect(googleRedirectUri({ ...cfg, FRONTEND_URL: "http://localhost:3000" })).toBe(
      "http://localhost:4000/api/v1/auth/google/callback",
    );
    expect(googleRedirectUri({ ...cfg, FRONTEND_URL: "\thttps://relay-ai-beta.vercel.app/" })).toBe(
      "https://relay-ai-beta.vercel.app/api/v1/auth/google/callback",
    );
  });

  it("builds an absolute authorization URL with trimmed credentials and state", () => {
    const url = new URL(
      googleAuthUrl(
        { ...cfg, GOOGLE_CLIENT_ID: " client-id.apps.googleusercontent.com ", GOOGLE_CLIENT_SECRET: " client-secret " },
        "state-123",
      ),
    );
    expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(url.searchParams.get("client_id")).toBe("client-id.apps.googleusercontent.com");
    expect(url.searchParams.get("redirect_uri")).toBe("https://relay-ai-beta.vercel.app/api/v1/auth/google/callback");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toBe("openid email profile");
    expect(url.searchParams.get("state")).toBe("state-123");
    expect(googleConfigured(cfg)).toBe(true);
  });
});

describe("Google code exchange", () => {
  const cfg = {
    GOOGLE_CLIENT_ID: "client-id.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "client-secret",
    GOOGLE_REDIRECT_URI: undefined,
    FRONTEND_URL: "https://relay-ai-beta.vercel.app",
    PORT: 4000,
  };

  const idToken = (claims: Record<string, unknown>) =>
    `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;

  const claims = (overrides: Record<string, unknown> = {}) => ({
    sub: "google-123",
    email: "Person@Example.com",
    email_verified: true,
    name: "Person Example",
    iss: "https://accounts.google.com",
    aud: cfg.GOOGLE_CLIENT_ID,
    exp: Math.floor(Date.now() / 1000) + 3600,
    ...overrides,
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("exchanges the code with the configured redirect URI and returns the verified profile", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id_token: idToken(claims()) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const profileResult = await exchangeGoogleCode(
      { ...cfg, GOOGLE_CLIENT_ID: " client-id.apps.googleusercontent.com ", GOOGLE_CLIENT_SECRET: " client-secret " },
      "auth-code",
    );
    expect(profileResult).toEqual({
      sub: "google-123",
      email: "Person@Example.com",
      emailVerified: true,
      name: "Person Example",
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    const sent = init.body as URLSearchParams;
    expect(sent.get("code")).toBe("auth-code");
    expect(sent.get("client_id")).toBe("client-id.apps.googleusercontent.com");
    expect(sent.get("client_secret")).toBe("client-secret");
    expect(sent.get("redirect_uri")).toBe("https://relay-ai-beta.vercel.app/api/v1/auth/google/callback");
    expect(sent.get("grant_type")).toBe("authorization_code");
  });

  it("rejects tokens minted for another client or already expired", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(new Response(JSON.stringify({ id_token: idToken(claims({ aud: "other-client" })) }), { status: 200 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id_token: idToken(claims({ exp: Math.floor(Date.now() / 1000) - 60 })) }), { status: 200 }),
        ),
    );

    await expect(exchangeGoogleCode(cfg, "code-1")).rejects.toThrow(/Google sign-in failed/i);
    await expect(exchangeGoogleCode(cfg, "code-2")).rejects.toThrow(/Google sign-in failed/i);
  });

  it("surfaces an error status from Google as a generic sign-in failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "redirect_uri_mismatch", error_description: "Bad Request" }), { status: 400 }),
      ),
    );
    await expect(exchangeGoogleCode(cfg, "code")).rejects.toThrow(/Google sign-in failed/i);
  });

  it("reports unverified email addresses so the auth service can reject them", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ id_token: idToken(claims({ email_verified: false })) }), { status: 200 }),
      ),
    );
    const result = await exchangeGoogleCode(cfg, "code");
    expect(result.emailVerified).toBe(false);
  });
});

describe("safe post-login redirect", () => {
  it("allows only same-origin absolute paths", () => {
    expect(safeNextPath("/tickets?status=OPEN")).toBe("/tickets?status=OPEN");
    expect(safeNextPath(null)).toBe("/dashboard");
  });

  it("blocks open-redirect tricks", () => {
    for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "javascript:alert(1)", "/ok\nSet-Cookie: x=1"]) {
      expect(safeNextPath(bad)).toBe("/dashboard");
    }
  });
});
