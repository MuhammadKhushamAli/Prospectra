import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AppState, BackHandler, StyleSheet, View } from "react-native";
import { router, usePathname } from "expo-router";

import { getSupabaseClient } from "../../config/supabaseClient";
import { TABLES } from "../../constants/tables";
import { DB_KEYS } from "../../constants/dbKeys";
import { resolveUserOrgMembership } from "../../services/onboarding/resolveUserOrgMembership";
import {
  registerDeviceFcmToken,
  subscribeToJobWebhooks,
  unregisterDeviceFcmToken,
} from "../../services/jobWebhookService";
import {
  emitOrgVerificationCleared,
  fetchOrgVerificationStatus,
  installVerificationAxiosInterceptor,
  subscribeToOrgVerificationIssues,
  triggerAsyncOrgVerificationRecheck,
  type OrgVerificationCode,
  type OrgVerificationIssue,
  type OrgVerificationStatusResponse,
} from "../../services/orgVerificationGuardService";
import type { JobWebhookEvent } from "../../types/prospecting";
import OrgVerificationErrorScreen from "./OrgVerificationErrorScreen";

const ACTIVE_VERIFICATION_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes

const EXEMPT_VERIFICATION_PATHS = new Set<string>([
  "/",
  "/auth",
  "/organization-registration",
  "/domain-verification",
  "/email-verification",
]);

function normalizePath(rawPath: string | null | undefined): string {
  if (!rawPath) return "/";
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function statusResponseToIssue(
  status: OrgVerificationStatusResponse,
): OrgVerificationIssue | null {
  if (status.verified || (status.domain_verified && status.email_verified)) {
    return null;
  }
  return {
    orgId: status.org_id,
    domain: status.domain,
    code: status.verification_code || "DOMAIN_AND_EMAIL_NOT_VERIFIED",
    domainVerified: Boolean(status.domain_verified),
    emailVerified: Boolean(status.email_verified),
    domainStatus: status.domain_status,
    emailStatus: status.email_status,
    domainError: status.domain_error,
    emailError: status.email_error,
    message:
      status.message ||
      "Domain DNS and sender email verification are required before continuing.",
  };
}

function webhookEventToIssue(
  event: JobWebhookEvent,
): OrgVerificationIssue | null {
  if (event.task_name !== "org_verification_check") return null;
  if (event.status === "done") return null;

  const domainVerified = Boolean(event.domain_verified);
  const emailVerified = Boolean(event.email_verified);
  if (domainVerified && emailVerified) return null;

  const code: OrgVerificationCode =
    (event.verification_code as OrgVerificationCode) ||
    (!domainVerified && !emailVerified
      ? "DOMAIN_AND_EMAIL_NOT_VERIFIED"
      : !domainVerified
        ? "DOMAIN_NOT_VERIFIED"
        : "EMAIL_NOT_VERIFIED");

  return {
    orgId: event.org_id,
    code,
    domainVerified,
    emailVerified,
    domainError: event.domain_error ?? null,
    emailError: event.email_error ?? null,
    message:
      event.message ||
      event.error ||
      "Domain DNS or sender email verification failed.",
  };
}

interface OrgVerificationGateProviderProps {
  children: ReactNode;
}

export default function OrgVerificationGateProvider({
  children,
}: OrgVerificationGateProviderProps) {
  const pathname = usePathname();
  const normalizedPathname = normalizePath(pathname);
  const isExemptRoute = EXEMPT_VERIFICATION_PATHS.has(normalizedPathname);

  const [orgId, setOrgId] = useState<string | null>(null);
  const [isFounder, setIsFounder] = useState<boolean>(false);
  const [issue, setIssue] = useState<OrgVerificationIssue | null>(null);
  const [isRechecking, setIsRechecking] = useState<boolean>(false);
  const [recheckFeedback, setRecheckFeedback] = useState<string | null>(null);

  const activeOrgIdRef = useRef<string | null>(null);
  activeOrgIdRef.current = orgId;
  const lastLiveRecheckAtRef = useRef<number>(Date.now());

  // Install global Axios 403 verification interceptor once on mount
  useEffect(() => {
    installVerificationAxiosInterceptor();
    const unsubscribeBus = subscribeToOrgVerificationIssues((nextIssue) => {
      setIssue(nextIssue);
      if (!nextIssue) {
        setRecheckFeedback(null);
        setIsRechecking(false);
      }
    });
    return unsubscribeBus;
  }, []);

  const syncVerificationStateFromBackend = useCallback(
    async (targetOrgId: string) => {
      const status = await fetchOrgVerificationStatus(targetOrgId);
      if (!status || activeOrgIdRef.current !== targetOrgId) return;

      if (status.verified) {
        setIssue(null);
        setRecheckFeedback(null);
        return;
      }

      // Immediately surface an error if either check failed or if the user is already past setup routes
      const nextIssue = statusResponseToIssue(status);
      if (nextIssue) {
        setIssue(nextIssue);
      }
    },
    [],
  );

  const resolveAndBootOrgSession = useCallback(
    async (triggerLiveRecheck: boolean) => {
      try {
        const supabase = getSupabaseClient();
        const { data: sessionData } = await supabase.auth.getSession();
        const userId = sessionData?.session?.user?.id;
        if (!userId) {
          setOrgId(null);
          setIsFounder(false);
          setIssue(null);
          setRecheckFeedback(null);
          return;
        }

        const membership = await resolveUserOrgMembership(supabase, userId);
        if (!membership.orgId) {
          setOrgId(null);
          setIsFounder(false);
          setIssue(null);
          return;
        }

        const resolvedOrgId = membership.orgId;
        setOrgId(resolvedOrgId);
        setIsFounder(!membership.isMember);

        // Register native FCM token for backend push notifications
        void registerDeviceFcmToken(resolvedOrgId);

        // Fast non-blocking DB status check + fire-and-forget async live DNS & SMTP check
        void syncVerificationStateFromBackend(resolvedOrgId);
        if (triggerLiveRecheck) {
          lastLiveRecheckAtRef.current = Date.now();
          void triggerAsyncOrgVerificationRecheck(resolvedOrgId, false);
        }
      } catch {
        // Non-fatal during session transitions
      }
    },
    [syncVerificationStateFromBackend],
  );

  // Track auth state changes (login, logout, initial session)
  useEffect(() => {
    void resolveAndBootOrgSession(true);

    const supabase = getSupabaseClient();
    const { data: authListener } = supabase.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") {
        setOrgId(null);
        setIsFounder(false);
        setIssue(null);
        setRecheckFeedback(null);
        setIsRechecking(false);
      } else if (
        event === "SIGNED_IN" ||
        event === "INITIAL_SESSION" ||
        event === "TOKEN_REFRESHED"
      ) {
        void resolveAndBootOrgSession(event !== "TOKEN_REFRESHED");
      }
    });

    return () => {
      authListener.subscription.unsubscribe();
    };
  }, [resolveAndBootOrgSession]);

  // Re-evaluate membership if user just finished creating/claiming an org and entered a non-exempt route
  useEffect(() => {
    if (!isExemptRoute && !orgId) {
      void resolveAndBootOrgSession(true);
    } else if (!isExemptRoute && orgId) {
      void syncVerificationStateFromBackend(orgId);
    }
  }, [
    isExemptRoute,
    normalizedPathname,
    orgId,
    resolveAndBootOrgSession,
    syncVerificationStateFromBackend,
  ]);

  // Root-level WebSocket listener + Supabase Realtime listener on domain_verifications
  useEffect(() => {
    if (!orgId) return;

    const unsubscribeWs = subscribeToJobWebhooks(
      orgId,
      (event: JobWebhookEvent) => {
        if (event.task_name !== "org_verification_check") return;
        setIsRechecking(false);

        if (event.status === "done") {
          setIssue(null);
          setRecheckFeedback(null);
          return;
        }

        const wsIssue = webhookEventToIssue(event);
        if (wsIssue) {
          setIssue(wsIssue);
          setRecheckFeedback(
            "Verification check completed — one or more checks are still failing.",
          );
        }
      },
      () => {
        void syncVerificationStateFromBackend(orgId);
      },
    );

    const supabase = getSupabaseClient();
    const realtimeChannel = supabase
      .channel(`org-verification-gate-${orgId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: TABLES.DOMAIN_VERIFICATIONS,
          filter: `${DB_KEYS.ORG_ID}=eq.${orgId}`,
        },
        () => {
          void syncVerificationStateFromBackend(orgId);
        },
      )
      .subscribe();

    let activeInterval: ReturnType<typeof setInterval> | null = null;

    const triggerActiveLiveRecheck = () => {
      if (AppState.currentState !== "active") return;
      lastLiveRecheckAtRef.current = Date.now();
      void triggerAsyncOrgVerificationRecheck(orgId, false);
    };

    const startActiveTimer = () => {
      if (activeInterval) {
        clearInterval(activeInterval);
      }
      activeInterval = setInterval(() => {
        triggerActiveLiveRecheck();
      }, ACTIVE_VERIFICATION_INTERVAL_MS);
    };

    const stopActiveTimer = () => {
      if (activeInterval) {
        clearInterval(activeInterval);
        activeInterval = null;
      }
    };

    if (AppState.currentState === "active") {
      startActiveTimer();
    }

    const appStateSub = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        void syncVerificationStateFromBackend(orgId);
        if (
          Date.now() - lastLiveRecheckAtRef.current >=
          ACTIVE_VERIFICATION_INTERVAL_MS
        ) {
          triggerActiveLiveRecheck();
        }
        startActiveTimer();
      } else {
        stopActiveTimer();
      }
    });

    return () => {
      stopActiveTimer();
      unsubscribeWs();
      void supabase.removeChannel(realtimeChannel);
      appStateSub.remove();
    };
  }, [orgId, syncVerificationStateFromBackend]);

  const shouldBlockScreen = Boolean(issue && !isExemptRoute);

  // Prevent Android hardware back button from bypassing the full-screen blocker
  useEffect(() => {
    if (!shouldBlockScreen) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => sub.remove();
  }, [shouldBlockScreen]);

  const handleRecheckNow = useCallback(async () => {
    if (!orgId || isRechecking) return;
    setIsRechecking(true);
    setRecheckFeedback(null);

    await triggerAsyncOrgVerificationRecheck(orgId, true);

    // Fallback status sync in case WebSocket event finished before/during reconnect
    setTimeout(async () => {
      const latest = await fetchOrgVerificationStatus(orgId);
      setIsRechecking(false);
      if (!latest) return;
      if (latest.verified) {
        emitOrgVerificationCleared();
      } else {
        const nextIssue = statusResponseToIssue(latest);
        if (nextIssue) {
          setIssue(nextIssue);
          setRecheckFeedback(
            "Still unverified. Please fix the highlighted settings and try again.",
          );
        }
      }
    }, 3000);
  }, [isRechecking, orgId]);

  const handleFixDomain = useCallback(() => {
    router.push("/domain-verification" as any);
  }, []);

  const handleFixEmail = useCallback(() => {
    router.push("/email-verification" as any);
  }, []);

  const handleLogout = useCallback(async () => {
    void unregisterDeviceFcmToken(activeOrgIdRef.current);
    try {
      await getSupabaseClient().auth.signOut();
    } catch {
      // ignore sign-out error
    }
    setIssue(null);
    setOrgId(null);
    router.replace("/auth" as any);
  }, []);

  return (
    <View style={styles.container}>
      {children}
      {shouldBlockScreen && issue ? (
        <OrgVerificationErrorScreen
          issue={issue}
          isFounder={isFounder}
          isRechecking={isRechecking}
          recheckFeedback={recheckFeedback}
          onFixDomain={handleFixDomain}
          onFixEmail={handleFixEmail}
          onRecheck={handleRecheckNow}
          onLogout={handleLogout}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
