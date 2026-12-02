import type { CompanyProspect } from "./company";
import type { EmailProspect, EmailReplyItem } from "./email";

export type ProspectingTab = "companies" | "emails";

export type ProspectingRole = "founder" | "member";

export type DomainReputationTier = "HIGH" | "MEDIUM" | "WARMING_UP" | "LOW" | "BAD";

export interface EmailQuotaStatus {
  orgId: string;
  userId: string;
  dailyLimit: number;
  sentToday: number;
  remainingToday: number;
  thresholdMet: boolean;
  domainReputation: DomainReputationTier | string;
  spamRiskScore: number;
  lastReputationCheckAt?: string | null;
  totalEmailsSentCount?: number;
  resetsAtUtc?: string | null;
}

export interface ProspectingData {
  companies: CompanyProspect[];
  emails: EmailProspect[];
  role: ProspectingRole;
  currentUserId: string | null;
  orgId: string | null;
  orgName?: string | null;
  orgDomain?: string | null;
  selectedCountry?: string | null;
  emailQuota?: EmailQuotaStatus | null;
}

export interface SearchCompanyRequest {
  token: string;
  org_id: string;
}

export interface SearchCompanyResponse {
  status: "queued" | "started" | "threshold_met" | "already_running" | "cooldown" | "error";
  job_id?: string | null;
  pending: number;
  threshold: number;
  message?: string;
  cooldown_remaining?: number;
  cooldown_seconds?: number;
}

export interface WriteEmailRequest {
  token: string;
  org_id: string;
  target_company_id: string;
  recipient_emails?: string[];
  org_domain?: string | null;
  user_id?: string | null;
  feedback?: string | null;
}

export interface WriteEmailResponse {
  status: "queued" | "success" | "partial" | "error";
  job_id?: string | null;
  email_id?: string | null;
  subject?: string | null;
  body?: string | null;
  review_score?: number | null;
  errors?: string[];
  message?: string;
}

export interface JobWebhookEvent {
  job_id: string;
  task_name:
    | "search_companies_arq_task"
    | "write_email_arq_task"
    | "send_email_arq_task"
    | "check_email_replies_arq_task"
    | "email_reply_detected"
    | "org_verification_check"
    | string;
  org_id: string;
  user_id?: string | null;
  company_id?: string | null;
  email_id?: string | null;
  reply_count?: number | null;
  reply_from?: string | null;
  reply_subject?: string | null;
  reply_snippet?: string | null;
  replied_at?: string | null;
  replies?: EmailReplyItem[] | null;
  status:
    | "started"
    | "done"
    | "failed"
    | "not_done"
    | "cancelled"
    | "timeout"
    | "error";
  message: string;
  error?: string | null;
  domain_verified?: boolean | null;
  email_verified?: boolean | null;
  domain_error?: string | null;
  email_error?: string | null;
  verification_code?:
    | "VERIFIED"
    | "DOMAIN_NOT_VERIFIED"
    | "EMAIL_NOT_VERIFIED"
    | "DOMAIN_AND_EMAIL_NOT_VERIFIED"
    | string
    | null;
  timestamp?: number;
}
