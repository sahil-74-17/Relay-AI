/**
 * Non-destructive production bootstrap.
 *
 * Creates the five routing teams if they are missing and, when the
 * BOOTSTRAP_ADMIN_* environment variables are supplied, creates the first
 * ADMIN account (or promotes an existing account with that email).
 *
 * Unlike prisma/seed.ts this never deletes or truncates existing data and is
 * safe to run more than once. It does not log passwords or connection strings.
 *
 * Usage:
 *   BOOTSTRAP_ADMIN_EMAIL=you@example.com \
 *   BOOTSTRAP_ADMIN_PASSWORD='<strong password>' \
 *   BOOTSTRAP_ADMIN_NAME='Your Name' \
 *   npm run db:bootstrap
 */
import "dotenv/config";
import bcrypt from "bcryptjs";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../src/generated/prisma/client";
import type { Category } from "../src/generated/prisma/enums";

const TEAMS: { name: string; category: Category; description: string }[] = [
  { name: "Account Support", category: "ACCOUNT", description: "Sign-in, 2FA, SSO and account security" },
  { name: "Billing & Payments", category: "BILLING", description: "Payments, invoices, refunds and plans" },
  { name: "Technical Support", category: "TECHNICAL", description: "Bugs, API, integrations and performance" },
  { name: "Product Team", category: "FEATURE_REQUEST", description: "Feature requests and product feedback" },
  { name: "General Support", category: "GENERAL", description: "Questions, onboarding and everything else" },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Mirrors the registration password rule in src/validators/auth.validators.ts.
const PASSWORD_RE = /^(?=.*[A-Za-z])(?=.*\d).{8,200}$/;

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required");

  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });

  try {
    console.log("Ensuring routing teams (existing teams are left untouched):");
    let createdTeams = 0;
    for (const team of TEAMS) {
      const existing = await prisma.team.findUnique({ where: { category: team.category } });
      if (existing) {
        console.log(`  = ${team.category}: ${existing.name}`);
        continue;
      }
      try {
        const created = await prisma.team.create({ data: team });
        createdTeams += 1;
        console.log(`  + ${team.category}: ${created.name}`);
      } catch (err) {
        // Most likely a team with the same name already exists under another category.
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`  ! ${team.category}: could not create team "${team.name}" (${message})`);
        process.exitCode = 1;
      }
    }

    const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
    const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
    const name = process.env.BOOTSTRAP_ADMIN_NAME?.trim().slice(0, 80) || "Administrator";

    if (!email) {
      console.log("No BOOTSTRAP_ADMIN_EMAIL set; skipped admin account setup.");
      if (password) console.warn("BOOTSTRAP_ADMIN_PASSWORD was set without BOOTSTRAP_ADMIN_EMAIL; ignored.");
    } else {
      if (!EMAIL_RE.test(email)) throw new Error("BOOTSTRAP_ADMIN_EMAIL is not a valid email address");

      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) {
        if (existing.role !== "ADMIN" || !existing.isActive) {
          await prisma.user.update({ where: { id: existing.id }, data: { role: "ADMIN", isActive: true } });
          console.log(`Admin account ${email} already existed; promoted it to active ADMIN (password unchanged).`);
        } else {
          console.log(`Admin account ${email} already exists; left unchanged.`);
        }
      } else {
        if (!password) throw new Error("BOOTSTRAP_ADMIN_PASSWORD is required to create the first admin account");
        if (!PASSWORD_RE.test(password)) {
          throw new Error("BOOTSTRAP_ADMIN_PASSWORD must be 8-200 characters and include at least one letter and one number");
        }
        const passwordHash = await bcrypt.hash(password, 10);
        await prisma.user.create({ data: { email, name, passwordHash, role: "ADMIN" } });
        console.log(`Created ADMIN account ${email}.`);
      }
    }

    console.log(`Bootstrap complete (${createdTeams} team${createdTeams === 1 ? "" : "s"} created).`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error("Bootstrap failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
