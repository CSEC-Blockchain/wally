"use server";

import { neon } from "@neondatabase/serverless";

export type FormState = { status: "idle" | "done" | "error"; message: string; email: string; useCase: string };

const text = (data: FormData, name: string) => String(data.get(name) ?? "").trim();
const isEmail = (value: string) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

/*
 * The site connects as wally_site, which may only insert. It cannot read, change or delete signups.
 * ON CONFLICT has no target because naming one would need read access.
 */
async function save(table: "signups" | "removal_requests", email: string, useCase: string) {
  const url = process.env.SIGNUPS_DATABASE_URL;
  if (!url) throw new Error("SIGNUPS_DATABASE_URL is not set");
  const sql = neon(url, { fetchOptions: { signal: AbortSignal.timeout(8000) } });
  if (table === "signups") {
    await sql`INSERT INTO signups (email, use_case) VALUES (${email}, ${useCase || null}) ON CONFLICT DO NOTHING`;
  } else {
    await sql`INSERT INTO removal_requests (email) VALUES (${email}) ON CONFLICT DO NOTHING`;
  }
}

async function submit(table: "signups" | "removal_requests", data: FormData, done: string): Promise<FormState> {
  const email = text(data, "email").toLowerCase();
  const useCase = text(data, "useCase");
  const fail = (message: string): FormState => ({ status: "error", message, email, useCase });
  const success: FormState = { status: "done", message: done, email: "", useCase: "" };

  // People never see this field, so only bots fill it in.
  if (text(data, "website")) return success;
  if (!isEmail(email)) return fail("Enter an email address like name@example.com.");
  if (useCase.length > 1000) return fail("Keep your answer under 1,000 characters.");

  try {
    await save(table, email, useCase);
    return success;
  } catch (error) {
    // Log the cause only. The address must not end up in the server logs.
    console.error(`${table}: insert failed`, error instanceof Error ? error.name : "unknown");
    return fail("That didn’t go through, and nothing was saved. Please try again in a minute.");
  }
}

// The reply is the same for a repeated address, so the form never reveals who has signed up.
export async function requestAccess(_: FormState, data: FormData) {
  return submit("signups", data, "You’re on the list. We’ll email you when the testnet preview opens.");
}

export async function requestRemoval(_: FormState, data: FormData) {
  return submit("removal_requests", data, "Request received. If this address is on the list, we’ll delete it.");
}
