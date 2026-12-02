import axios from "axios";

import { getSupabaseClient } from "../config/supabaseClient";
import { backendApiPath } from "../constants/api";
import { resolveUserOrgMembership } from "./onboarding/resolveUserOrgMembership";

export type OrgVerificationCode =
  | "VERIFIED"
  | "DOMAIN_NOT_VERIFIED"
  | "EMAIL_NOT_VERIFIED"
  | "DOMAIN_AND_EMAIL_NOT_VERIFIED";

export interface OrgVerificationIssue {
  orgId: string;
  domain?: string | null;
  code: OrgVerificationCode;
  domainVerified: boolean;
  emailVerified: boolean;
  domainStatus?: string;
  emailStatus?: string;
  domainError?: string | null;
  emailError?: string | null;
  message: string;
}

export interface OrgVerificationStatusResponse {
  org_id: string;
  domain: string | null;
  has_record: boolean;
  verified: boolean;
  domain_verified: boolean;
  email_verified: boolean;
  domain_status: string;
  email_status: string;
  domain_error: string | null;
  email_error: string | null;
  verification_code: OrgVerificationCode;
  message: string;
  status?: string;
  queued?: boolean;
  job_id?: string;
}

const VERIFICATION_ERROR_CODES = new Set<string>([
  "DOMAIN_NOT_VERIFIED",
  "EMAIL_NOT_VERIFIED",
  "DOMAIN_AND_EMAIL_NOT_VERIFIED",
]);

type VerificationIssueListener = (issue: OrgVerificationIssue | null) => void;

const listeners = new Set<VerificationIssueListener>();
let interceptorInstalled = false;

export function subscribeToOrgVerificationIssues(
  listener: VerificationIssueListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitOrgVerificationIssue(issue: OrgVerificationIssue): void {
  listeners.forEach((listener) => {
    try {
      listener(issue);
    } catch {
      // Ignore listener errors
    }
  });
}

export function emitOrgVerificationCleared(): void {
  listeners.forEach((listener) => {
    try {
      listener(null);
    } catch {
      // Ignore listener errors
    }
  });
}

/**
 * Installs a global Axios response interceptor so ANY HTTP 403 returned by a
 * backend endpoint due to unverified Domain DNS or Email/SMTP immediately
 * triggers the full-screen Verification Error Screen.
 */
export function installVerificationAxiosInterceptor(): void {
  if (interceptorInstalled) return;
  interceptorInstalled = true;

  axios.interceptors.response.use(
    (response) => response,
    (error) => {
      const status = error?.response?.status;
      const detail = error?.response?.data?.detail;
      if (
        status === 403 &&
        detail &&
        typeof detail === "object" &&
        typeof detail.code === "string" &&
        VERIFICATION_ERROR_CODES.has(detail.code)
      ) {
        emitOrgVerificationIssue({
          orgId: String(detail.org_id || ""),
          domain: detail.domain ?? null,
          code: detail.code as OrgVerificationCode,
          domainVerified: Boolean(detail.domain_verified),
          emailVerified: Boolean(detail.email_verified),
          domainStatus: detail.domain_status,
          emailStatus: detail.email_status,
          domainError: detail.domain_error ?? null,
          emailError: detail.email_error ?? null,
          message:
            String(detail.message || "").trim() ||
            "Domain DNS and sender email verification are required before continuing.",
        });
      }
      return Promise.reject(error);
    },
  );
}

async function resolveSessionAndOrg(explicitOrgId?: string | null): Promise<{
  token: string;
  orgId: string;
} | null> {
  const supabase = getSupabaseClient();
  const { data: sessionData } = await supabase.auth.getSession();
  const token = sessionData?.session?.access_token;
  const userId = sessionData?.session?.user?.id;
  if (!token || !userId) return null;

  if (explicitOrgId) {
    return { token, orgId: explicitOrgId };
  }

  const membership = await resolveUserOrgMembership(supabase, userId);
  if (!membership.orgId) return null;

  return { token, orgId: membership.orgId };
}

/**
 * Fire-and-forget async trigger that asks the backend worker to live-verify
 * Domain DNS TXT and Email/SMTP without making the user wait during login/boot.
 */
export async function triggerAsyncOrgVerificationRecheck(
  explicitOrgId?: string | null,
  force = false,
): Promise<OrgVerificationStatusResponse | null> {
  try {
    const baseURL = process.env.EXPO_PUBLIC_BACKEND_URL?.trim().replace(/\/+$/, "");
    if (!baseURL) return null;

    const auth = await resolveSessionAndOrg(explicitOrgId);
    if (!auth) return null;

    const { data } = await axios.post<OrgVerificationStatusResponse>(
      `${baseURL}${backendApiPath.recheckOrgVerificationAsync}`,
      {
        token: auth.token,
        org_id: auth.orgId,
        force,
      },
    );
    return data ?? null;
  } catch {
    return null;
  }
}

/**
 * Fast DB-backed verification health lookup (zero DNS/SMTP wait).
 */
export async function fetchOrgVerificationStatus(
  explicitOrgId?: string | null,
): Promise<OrgVerificationStatusResponse | null> {
  try {
    const baseURL = process.env.EXPO_PUBLIC_BACKEND_URL?.trim().replace(/\/+$/, "");
    if (!baseURL) return null;

    const auth = await resolveSessionAndOrg(explicitOrgId);
    if (!auth) return null;

    const { data } = await axios.post<OrgVerificationStatusResponse>(
      `${baseURL}${backendApiPath.orgVerificationStatus}`,
      {
        token: auth.token,
        org_id: auth.orgId,
      },
    );
    return data ?? null;
  } catch {
    return null;
  }
}
