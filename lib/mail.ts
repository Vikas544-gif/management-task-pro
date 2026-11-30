import type { Resend } from "resend";

// Resend v4 does not throw when it rejects a send. It returns { data, error }.
// This wrapper turns a rejection into a thrown Error so callers can see the
// real reason instead of reporting a false success.
export async function sendOrThrow(resend: Resend, payload: Parameters<Resend["emails"]["send"]>[0]) {
  const { data, error } = await resend.emails.send(payload);
  if (error) {
    const e: any = error;
    throw new Error(`${e.name ? e.name + ": " : ""}${e.message || "Resend rejected the email"}`);
  }
  return data;
}
