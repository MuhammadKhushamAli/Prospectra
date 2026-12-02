import { getSupabaseClient } from "../../config/supabaseClient";
import { TABLES } from "../../constants/tables";
import { DB_KEYS } from "../../constants/dbKeys";

export interface VerificationCompletionStatus {
  hasRecord: boolean;
  domainVerified: boolean;
  emailVerified: boolean;
  domainStatus: string;
  emailStatus: string;
  domainError: string | null;
  emailError: string | null;
}

/**
 * Inspect whether domain ownership and email/SMTP verification are completed for an organization.
 */
export async function getVerificationCompletionStatus(
  supabase: ReturnType<typeof getSupabaseClient>,
  orgId: string,
): Promise<VerificationCompletionStatus> {
  const { data: domainRec } = await supabase
    .from(TABLES.DOMAIN_VERIFICATIONS)
    .select("*")
    .eq(DB_KEYS.ORG_ID, orgId)
    .limit(1)
    .maybeSingle();

  if (!domainRec) {
    return {
      hasRecord: false,
      domainVerified: false,
      emailVerified: false,
      domainStatus: "missing",
      emailStatus: "missing",
      domainError: "Organization domain ownership has not been verified yet.",
      emailError: "Sender email and SMTP configuration have not been verified yet.",
    };
  }

  const recAny = domainRec as Record<string, any>;
  const domainStatus = String(recAny.verification_status || "pending")
    .trim()
    .toLowerCase();
  const domainVerified = domainStatus === "verified";

  const emailDetails =
    recAny.email_verification_details ||
    recAny.dns_records?.email_verification ||
    null;
  const emailStatus = String(
    recAny.email_verification_status ||
      emailDetails?.status ||
      (emailDetails?.verified === true ? "verified" : "pending"),
  )
    .trim()
    .toLowerCase();
  const emailVerified = emailStatus === "verified";

  const domainError = !domainVerified
    ? domainStatus === "failed"
      ? `DNS TXT verification record (_prospectra.${recAny.domain || "domain"}) could not be verified.`
      : `Domain ownership for ${recAny.domain || "your domain"} is not verified.`
    : null;

  const rawErrors = Array.isArray(emailDetails?.errors)
    ? emailDetails.errors.filter((e: unknown) => Boolean(e && String(e).trim()))
    : [];
  const emailError = !emailVerified
    ? rawErrors.length > 0
      ? rawErrors.join("; ")
      : emailStatus === "failed"
        ? "Sender email & SMTP authentication failed. Please check your SMTP credentials."
        : "Sender email & SMTP configuration is not verified."
    : null;

  return {
    hasRecord: true,
    domainVerified,
    emailVerified,
    domainStatus,
    emailStatus,
    domainError,
    emailError,
  };
}

/**
 * Check whether domain ownership is verified for an organization.
 */
export async function isDomainVerified(
  supabase: ReturnType<typeof getSupabaseClient>,
  orgId: string,
): Promise<boolean> {
  const status = await getVerificationCompletionStatus(supabase, orgId);
  return status.domainVerified;
}

/**
 * Check whether both domain ownership and email/SMTP verification are completed for an organization.
 */
export async function isDomainAndEmailVerified(
  supabase: ReturnType<typeof getSupabaseClient>,
  orgId: string,
): Promise<boolean> {
  const status = await getVerificationCompletionStatus(supabase, orgId);
  return status.domainVerified && status.emailVerified;
}
