import { describe, expect, it } from "vitest";
import { parseEnv } from "../src/config/env";

const base = {
  DATABASE_URL: "postgresql://relay:relay@localhost:5432/relay",
  JWT_SECRET: "x".repeat(32),
};

describe("environment parsing", () => {
  it("trims dashboard whitespace and normalizes origins/blank optional values", () => {
    const parsed = parseEnv({
      ...base,
      FRONTEND_URL: "\thttps://relay-ai-beta.vercel.app/ ",
      CORS_ORIGIN: " https://relay-ai-beta.vercel.app , https://www.relay-ai-beta.vercel.app/ ",
      GOOGLE_CLIENT_ID: " 123.apps.googleusercontent.com ",
      GOOGLE_CLIENT_SECRET: "\tsecret-value\n",
      GOOGLE_REDIRECT_URI: "   ",
      COOKIE_SECURE: " true ",
      TRUST_PROXY: "\ttrue\n",
      LLM_BASE_URL: "",
      SMTP_HOST: "  ",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    expect(parsed.data.FRONTEND_URL).toBe("https://relay-ai-beta.vercel.app");
    expect(parsed.data.CORS_ORIGIN).toBe("https://relay-ai-beta.vercel.app,https://www.relay-ai-beta.vercel.app");
    expect(parsed.data.GOOGLE_CLIENT_ID).toBe("123.apps.googleusercontent.com");
    expect(parsed.data.GOOGLE_CLIENT_SECRET).toBe("secret-value");
    expect(parsed.data.GOOGLE_REDIRECT_URI).toBeUndefined();
    expect(parsed.data.COOKIE_SECURE).toBe(true);
    expect(parsed.data.TRUST_PROXY).toBe(true);
    expect(parsed.data.LLM_BASE_URL).toBeUndefined();
    expect(parsed.data.SMTP_HOST).toBeUndefined();
  });

  it("keeps local development defaults", () => {
    const parsed = parseEnv(base);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    expect(parsed.data.FRONTEND_URL).toBe("http://localhost:3000");
    expect(parsed.data.CORS_ORIGIN).toBe("http://localhost:3000");
    expect(parsed.data.GOOGLE_CLIENT_ID).toBeUndefined();
    expect(parsed.data.GOOGLE_CLIENT_SECRET).toBeUndefined();
  });

  it("rejects blank production URLs, whitespace-only secrets and invalid CORS entries", () => {
    expect(parseEnv({ ...base, FRONTEND_URL: "   " }).success).toBe(false);
    expect(parseEnv({ ...base, JWT_SECRET: " ".repeat(32) }).success).toBe(false);
    expect(parseEnv({ ...base, CORS_ORIGIN: "https://relay-ai-beta.vercel.app,not a url" }).success).toBe(false);
    expect(parseEnv({ ...base, CORS_ORIGIN: " , " }).success).toBe(false);
    expect(parseEnv({ ...base, FRONTEND_URL: "ftp://relay-ai-beta.vercel.app" }).success).toBe(false);
    expect(parseEnv({ ...base, GOOGLE_REDIRECT_URI: "ftp://relay-ai-beta.vercel.app/callback" }).success).toBe(false);
  });
});
