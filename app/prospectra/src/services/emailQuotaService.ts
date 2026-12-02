import axios from "axios";

import { getSupabaseClient } from "../config/supabaseClient";
import { backendApiPath } from "../constants/api";
import { DB_KEYS } from "../constants/dbKeys";
import { TABLES } from "../constants/tables";
import type { EmailQuotaStatus } from "../types/prospecting";
import { resolveUserOrgMembership } from "./onboarding/resolveUserOrgMembership";

function mapRawQuotaPayload(raw: Record<string, any>): EmailQuotaStatus {
  const dailyLimit = Math.max(0, Number(raw.daily_limit ?? 25));
  const sentToday = Math.max(0, Number(raw.sent_today ?? 0));
  const remainingToday = Math.max(
    0,
    Number(raw.remaining_today ?? Math.max(0, dailyLimit - sentToday)),
  );
  return {
    orgId: String(raw.org_id || ""),
    userId: String(raw.user_id || ""),
    dailyLimit,
    sentToday,
    remainingToday,
    thresholdMet: Boolean(raw.threshold_met ?? remainingToday <= 0),
    domainReputation: String(raw.domain_reputation || "WARMING_UP"),
    spamRiskScore: Number(raw.spam_risk_score ?? 20),
    lastReputationCheckAt: raw.last_reputation_check_at ?? null,
    totalEmailsSentCount: Number(raw.total_emails_sent_count ?? 0),
    resetsAtUtc: raw.resets_at_utc ?? null,
  };
}

/**
 * Trigger the one-time initial domain reputation assessment when a founder
 * first creates an organization (never invoked for invited teammates).
 */
export async function triggerFounderInitialReputationCheck(
  orgId: string,
): Promise<void> {
  try {
    const baseURL = process.env.EXPO_PUBLIC_BACKEND_URL?.trim().replace(
      /\/+$/,
      "",
    );
    if (!baseURL || !orgId) return;

    const supabase = getSupabaseClient();
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData?.session?.access_token;
    if (!token) return;

    await axios.post(`${baseURL}${backendApiPath.reputationCheckInitial}`, {
      token,
      org_id: orgId,
    });
  } catch {
    // Fire-and-forget during onboarding; daily cron / backend defaults still protect sending
  }
}

/**
 * Fetch the user's live daily email quota & domain spam-risk status directly from Supabase
 * (with automatic UTC day reset), falling back to direct table reads or backend API.
 */
export async function fetchUserEmailQuota(
  explicitOrgId?: string | null,
  explicitUserId?: string | null,
): Promise<EmailQuotaStatus | null> {
  try {
    const supabase = getSupabaseClient();
    const { data: sessionData } = await supabase.auth.getSession();
    const authUserId = sessionData?.session?.user?.id;
    const token = sessionData?.session?.access_token;
    if (!authUserId) return null;

    let orgId = explicitOrgId || null;
    if (!orgId) {
      const membership = await resolveUserOrgMembership(supabase, authUserId);
      orgId = membership.orgId;
    }
    if (!orgId) return null;

    const targetUserId =
      explicitUserId && explicitUserId.trim()
        ? explicitUserId.trim()
        : authUserId;

    // 1. Primary: PostgreSQL RPC (exact server-time UTC day calculation)
    const { data: rpcData, error: rpcErr } = await supabase.rpc(
      "get_user_email_quota_status",
      {
        p_org_id: orgId,
        p_user_id: targetUserId,
      },
    );

    if (!rpcErr && rpcData && typeof rpcData === "object") {
      return mapRawQuotaPayload(rpcData as Record<string, any>);
    }

    // 2. Direct table fallback
    const [{ data: orgRow }, { data: memRow }] = await Promise.all([
      supabase
        .from(TABLES.ORGANIZATIONS)
        .select(
          `${DB_KEYS.DAILY_EMAIL_LIMIT_PER_USER}, ${DB_KEYS.DOMAIN_REPUTATION}, ${DB_KEYS.SPAM_RISK_SCORE}, ${DB_KEYS.LAST_REPUTATION_CHECK_AT}`,
        )
        .eq(DB_KEYS.ID, orgId)
        .limit(1)
        .maybeSingle(),
      supabase
        .from(TABLES.ORGANIZATION_MEMBERS)
        .select(
          `${DB_KEYS.DAILY_EMAILS_SENT_COUNT}, ${DB_KEYS.EMAILS_COUNT_DATE}, ${DB_KEYS.TOTAL_EMAILS_SENT_COUNT}`,
        )
        .eq(DB_KEYS.ORG_ID, orgId)
        .eq(DB_KEYS.USER_ID, targetUserId)
        .limit(1)
        .maybeSingle(),
    ]);

    if (orgRow) {
      const todayUtc = new Date().toISOString().slice(0, 10);
      const countDate = String((memRow as any)?.emails_count_date || "").slice(
        0,
        10,
      );
      const sentToday =
        countDate && countDate >= todayUtc
          ? Math.max(0, Number((memRow as any)?.daily_emails_sent_count ?? 0))
          : 0;
      const dailyLimit = Math.max(
        0,
        Number((orgRow as any).daily_email_limit_per_user ?? 25),
      );
      const remainingToday = Math.max(0, dailyLimit - sentToday);

      return {
        orgId,
        userId: targetUserId,
        dailyLimit,
        sentToday,
        remainingToday,
        thresholdMet: remainingToday <= 0,
        domainReputation: String(
          (orgRow as any).domain_reputation || "WARMING_UP",
        ),
        spamRiskScore: Number((orgRow as any).spam_risk_score ?? 20),
        lastReputationCheckAt:
          (orgRow as any).last_reputation_check_at ?? null,
        totalEmailsSentCount: Number(
          (memRow as any)?.total_emails_sent_count ?? 0,
        ),
      };
    }

    // 3. Backend HTTP fallback
    const baseURL = process.env.EXPO_PUBLIC_BACKEND_URL?.trim().replace(
      /\/+$/,
      "",
    );
    if (baseURL && token) {
      const { data } = await axios.post(
        `${baseURL}${backendApiPath.reputationQuota}`,
        {
          token,
          org_id: orgId,
          ...(targetUserId !== authUserId
            ? { target_user_id: targetUserId }
            : {}),
        },
      );
      if (data) return mapRawQuotaPayload(data);
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Subscribe to real-time changes on `organizations` (reputation/daily limit) and
 * `organization_members` (per-user daily sent counter) so UI updates immediately.
 */
export function subscribeToEmailQuotaRealtime(
  orgId: string | null | undefined,
  userId: string | null | undefined,
  onQuotaChange: () => void,
): () => void {
  if (!orgId) return () => {};
  const supabase = getSupabaseClient();
  const channelName = `email-quota-${orgId}-${Date.now()}`;

  const channel = supabase
    .channel(channelName)
    .on(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: TABLES.ORGANIZATIONS,
        filter: `${DB_KEYS.ID}=eq.${orgId}`,
      },
      () => {
        onQuotaChange();
      },
    )
    .on(
      "postgres_changes",
      {
        event: "UPDATE",
        schema: "public",
        table: TABLES.ORGANIZATION_MEMBERS,
        filter: `${DB_KEYS.ORG_ID}=eq.${orgId}`,
      },
      (payload) => {
        const row = payload.new as Record<string, any> | undefined;
        if (!userId || !row?.user_id || row.user_id === userId) {
          onQuotaChange();
        }
      },
    )
    .subscribe();

  return () => {
    void supabase.removeChannel(channel);
  };
}
