import "dotenv/config";
import { z } from "zod";

const bool = z
  .string()
  .optional()
  .transform((v) => v === "true" || v === "1");

/** Optional environment values that are blank (or whitespace-only) count as unset. */
const blankToUndefined = (value: unknown) => {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
};

const httpUrl = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), "Must be an http(s) URL");

const optionalString = z.preprocess(blankToUndefined, z.string().optional());
const optionalHttpUrl = z.preprocess(blankToUndefined, httpUrl.optional());

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  JWT_SECRET: z.string().min(16, "JWT_SECRET must be at least 16 characters"),
  JWT_EXPIRES_IN: z.string().default("1d"),
  COOKIE_SECURE: bool,
  // Comma-separated browser origins. Normalized to canonical origins (no trailing
  // slash, spaces or duplicates) so browser Origin headers match reliably.
  CORS_ORIGIN: z
    .string()
    .default("http://localhost:3000")
    .transform((value, ctx) => {
      const entries = value.split(",").map((entry) => entry.trim()).filter(Boolean);
      const origins: string[] = [];
      for (const entry of entries) {
        if (!httpUrl.safeParse(entry).success) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Invalid origin "${entry}"` });
          return z.NEVER;
        }
        origins.push(new URL(entry).origin);
      }
      if (origins.length === 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "At least one origin is required" });
        return z.NEVER;
      }
      return [...new Set(origins)].join(",");
    }),
  ML_SERVICE_URL: httpUrl.default("http://localhost:8000"),
  ML_TIMEOUT_MS: z.coerce.number().int().positive().default(20000),
  LLM_PROVIDER: z.enum(["anthropic", "openai", "none"]).default("none"),
  LLM_API_KEY: optionalString,
  LLM_MODEL: optionalString,
  LLM_BASE_URL: optionalHttpUrl,
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  // Google OAuth is optional: without these the email/password flow is unaffected.
  GOOGLE_CLIENT_ID: optionalString,
  GOOGLE_CLIENT_SECRET: optionalString,
  GOOGLE_REDIRECT_URI: optionalHttpUrl,
  // Canonical frontend origin (no trailing slash). Used for OAuth and reset links.
  FRONTEND_URL: httpUrl
    .default("http://localhost:3000")
    .transform((value) => new URL(value).origin),
  // SMTP for transactional email (password reset). Without SMTP_HOST the reset
  // flow uses a development-only fallback instead of pretending an email was sent.
  SMTP_HOST: optionalString,
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: bool,
  SMTP_USER: optionalString,
  SMTP_PASS: optionalString,
  SMTP_FROM: z.string().default("Relay <no-reply@localhost>"),
  // Only trust X-Forwarded-For when the API sits behind a proxy you control.
  TRUST_PROXY: bool,
  UPLOAD_DIR: z.string().default("uploads"),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(10),
  RUN_WORKERS: z
    .string()
    .optional()
    .transform((v) => v !== "false"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

/**
 * Hosting dashboards often keep stray spaces, tabs or newlines pasted into
 * environment values. Trim every string before validation so a value such as
 * `FRONTEND_URL="\thttps://app.example.com"` cannot leak into redirects/URLs.
 */
export function cleanEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(source).map(([key, value]) => [key, typeof value === "string" ? value.trim() : value]),
  );
}

export function parseEnv(source: NodeJS.ProcessEnv = process.env) {
  return schema.safeParse(cleanEnv(source));
}

const parsed = parseEnv(process.env);
if (!parsed.success) {
  // Fail fast at boot with a readable message instead of failing later at runtime.
  console.error("Invalid environment configuration:\n", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
export const isProd = env.NODE_ENV === "production";
