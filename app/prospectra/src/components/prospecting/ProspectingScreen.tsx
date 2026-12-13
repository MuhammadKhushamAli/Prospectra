import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import {
  ArrowLeft,
  Briefcase,
  Building2,
  CheckCircle2,
  ChevronRight,
  Clock,
  Globe,
  Layers,
  Lightbulb,
  Mail,
  MessageSquare,
  RefreshCw,
  Send,
  ShieldCheck,
  Sparkles,
  User,
  XCircle,
} from "lucide-react-native";

import { tokens } from "../../constants/theme";
import { useTheme } from "../../hooks/useTheme";
import { checkUserOnboardingStatus } from "../../services/onboardingService";
import {
  getCachedCountries,
  getCountries,
  type CountryOption,
} from "../../services/countriesService";
import { updateUserSelectedCountry } from "../../services/profileService";
import {
  dedupeEmailsByCompany,
  ensureMobileNotificationPermissions,
  fetchContactsForCompany,
  fetchProspectingData,
  fetchJobStatus,
  initiateCompanyFinder,
  requestEmailGeneration,
  sendMobileJobNotification,
  sendOutreachEmailViaBackend,
  subscribeToJobWebhooks,
  subscribeToProspectingRealtime,
  updateCompanyStatusInDb,
  updateEmailContentInDb,
  updateEmailStatusInDb,
  type RealtimeContactRow,
} from "../../services/prospectingService";
import type {
  CompanyFilter,
  CompanyProspect,
  EmailFilter,
  EmailProspect,
  EmailQuotaStatus,
  ProspectingRole,
  ProspectingTab,
} from "../../types/prospecting";
import {
  fetchUserEmailQuota,
  subscribeToEmailQuotaRealtime,
} from "../../services/emailQuotaService";
import CompanyDetailModal from "./CompanyDetailModal";
import EmailDetailModal from "./EmailDetailModal";
import { CompanyCard } from "./CompanyCard";
import { EmailCard } from "./EmailCard";
import { ProspectingKpiStrip } from "./ProspectingKpiStrip";
import { EmailQuotaSideDrawer } from "./EmailSendQuotaBanner";
import { CompanyFilterBar } from "./CompanyFilterBar";
import { EmailFilterBar } from "./EmailFilterBar";
import { CountrySelectField } from "./CountrySelectField";
import NotificationBanner from "../ui/NotificationBanner";
import type { NotificationVariant } from "../../types/ui";

export default function ProspectingScreen() {
  const colors = useTheme();
  const searchParams = useLocalSearchParams<{
    memberId?: string;
    memberName?: string;
    tab?: string;
  }>();

  const [activeTab, setActiveTab] = useState<ProspectingTab>(
    searchParams.tab === "emails" ? "emails" : "companies",
  );
  const [targetMemberId, setTargetMemberId] = useState<string | null>(
    searchParams.memberId || null,
  );
  const [targetMemberName, setTargetMemberName] = useState<string | null>(
    searchParams.memberName || null,
  );

  useEffect(() => {
    if (searchParams.memberId !== undefined) {
      setTargetMemberId(searchParams.memberId || null);
      setTargetMemberName(searchParams.memberName || null);
      if (searchParams.tab === "emails" || searchParams.tab === "companies") {
        setActiveTab(searchParams.tab);
      }
    }
  }, [searchParams.memberId, searchParams.memberName, searchParams.tab]);

  const [companyFilter, setCompanyFilter] = useState<CompanyFilter>("pending");
  const [emailFilter, setEmailFilter] = useState<EmailFilter>("pending");

  const [userRole, setUserRole] = useState<ProspectingRole>("founder");
  const [orgName, setOrgName] = useState<string | null>(null);
  const [orgDomain, setOrgDomain] = useState<string | null>(null);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);

  const [companies, setCompanies] = useState<CompanyProspect[]>([]);
  const [emails, setEmails] = useState<EmailProspect[]>([]);
  const [emailQuota, setEmailQuota] = useState<EmailQuotaStatus | null>(null);
  const [countries, setCountries] = useState<CountryOption[]>(() =>
    getCachedCountries(),
  );
  const [isLoadingCountries, setIsLoadingCountries] = useState<boolean>(
    () => getCachedCountries().length === 0,
  );
  const [countriesError, setCountriesError] = useState<string | null>(null);
  const [selectedCountry, setSelectedCountry] = useState<string | null>(null);
  const [isSavingCountry, setIsSavingCountry] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isFindingCompanies, setIsFindingCompanies] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const activeSearchJobIdRef = useRef<string | null>(null);
  const [notification, setNotification] = useState<{
    variant: NotificationVariant;
    message: string;
  } | null>(null);
  const notificationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const pushAppNotification = useCallback(
    (variant: NotificationVariant, message: string) => {
      if (notificationTimerRef.current) {
        clearTimeout(notificationTimerRef.current);
      }
      setNotification({ variant, message });
      notificationTimerRef.current = setTimeout(() => {
        setNotification(null);
      }, 60_000);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (notificationTimerRef.current) {
        clearTimeout(notificationTimerRef.current);
      }
    };
  }, []);

  const [processingCompanyId, setProcessingCompanyId] =
    useState<string | null>(null);

  const [selectedCompany, setSelectedCompany] =
    useState<CompanyProspect | null>(null);
  const [selectedEmail, setSelectedEmail] = useState<EmailProspect | null>(
    null,
  );

  const getAssociatedEmailForCompany = (companyId: string) => {
    return emails.find((e) => e.company_id === companyId) || null;
  };

  const getAssociatedCompanyForEmail = (companyId: string) => {
    return companies.find((c) => c.id === companyId) || null;
  };

  const loadCountries = useCallback(async (forceRefresh = false) => {
    if (!forceRefresh) {
      const cached = getCachedCountries();
      if (cached.length > 0) {
        setCountries(cached);
        setIsLoadingCountries(false);
        setCountriesError(null);
        return;
      }
    }

    setIsLoadingCountries(true);
    setCountriesError(null);
    try {
      const list = await getCountries({ forceRefresh });
      setCountries(list);
    } catch (err: any) {
      setCountriesError(
        err?.message ||
          "Failed to load countries. Please check your internet connection.",
      );
    } finally {
      setIsLoadingCountries(false);
    }
  }, []);

  useEffect(() => {
    void loadCountries(false);
  }, [loadCountries]);

  const loadData = useCallback(async () => {
    try {
      const data = await fetchProspectingData(targetMemberId);
      setCompanies(data.companies);
      setEmails(data.emails);
      setSelectedCompany((prev) =>
        prev ? (data.companies.find((c) => c.id === prev.id) ?? null) : null,
      );
      setSelectedEmail((prev) =>
        prev ? (data.emails.find((e) => e.id === prev.id) ?? null) : null,
      );
      setUserRole(data.role);
      setOrgName(data.orgName || null);
      setOrgDomain(data.orgDomain || null);
      setOrgId(data.orgId);
      setCurrentUserId(data.currentUserId);
      setSelectedCountry(data.selectedCountry ?? null);
      if (data.orgId && data.currentUserId) {
        const effectiveQuotaUser =
          data.role === "founder" && targetMemberId && targetMemberId.trim()
            ? targetMemberId.trim()
            : data.currentUserId;
        void fetchUserEmailQuota(data.orgId, effectiveQuotaUser).then(
          (q) => {
            if (q) setEmailQuota(q);
          },
        );
      }
    } finally {
      setIsLoading(false);
    }
  }, [targetMemberId]);

  const handleSelectCountry = useCallback(
    async (country: CountryOption) => {
      if (isSavingCountry) return;
      const nextName = country.name.trim();
      if (!nextName) return;
      if (selectedCountry?.trim().toLowerCase() === nextName.toLowerCase()) {
        return;
      }

      const previousCountry = selectedCountry;
      setSelectedCountry(nextName);
      setIsSavingCountry(true);

      try {
        const saved = await updateUserSelectedCountry(nextName, orgId);
        setSelectedCountry(saved);
        pushAppNotification(
          "success",
          `Target country updated to ${saved || nextName}. Only companies in ${saved || nextName} will be searched.`,
        );
      } catch (err: any) {
        setSelectedCountry(previousCountry);
        pushAppNotification(
          "error",
          err?.message || "Failed to save selected country to your profile.",
        );
      } finally {
        setIsSavingCountry(false);
      }
    },
    [isSavingCountry, orgId, pushAppNotification, selectedCountry],
  );

  useFocusEffect(
    useCallback(() => {
      let isMounted = true;
      async function guardAndLoad() {
        try {
          const status = await checkUserOnboardingStatus();
          if (!isMounted) return;
          if (status.targetRoute !== "/home") {
            router.replace(status.targetRoute as any);
            return;
          }
          await loadData();
        } catch {
          if (isMounted) router.replace("/auth");
        }
      }
      guardAndLoad();
      return () => {
        isMounted = false;
      };
    }, [loadData]),
  );

  const orgIdRef = useRef<string | null>(orgId);
  useEffect(() => {
    orgIdRef.current = orgId;
  }, [orgId]);

  const companiesRef = useRef<CompanyProspect[]>(companies);
  useEffect(() => {
    companiesRef.current = companies;
  }, [companies]);

  const pendingContactsRef = useRef<Map<string, RealtimeContactRow[]>>(new Map());

  // Silent foreground catch-up sync when returning from background (no manual refresh required)
  useEffect(() => {
    const sub = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active" && orgIdRef.current) {
        void loadData();
      }
    });
    return () => {
      sub.remove();
    };
  }, [loadData]);

  // Subscribe to Supabase Realtime changes on companies, contacts, emails, and user profile
  useEffect(() => {
    const mergeCompanyUpdate = (
      existing: CompanyProspect,
      incoming: CompanyProspect,
    ): CompanyProspect => ({
      ...incoming,
      emails:
        incoming.emails !== undefined ? incoming.emails : existing.emails,
    });

    const mergeContactIntoList = (
      existingEmails: CompanyProspect["emails"],
      contact: {
        email: string;
        email_of: string;
        is_verified: boolean;
        first_name: string | null;
        last_name: string | null;
        is_reachable?: string;
      },
      eventType: "INSERT" | "UPDATE" | "DELETE",
    ) => {
      const current = Array.isArray(existingEmails) ? existingEmails : [];
      const targetEmail = contact.email.trim().toLowerCase();
      if (eventType === "DELETE") {
        return current.filter(
          (e) => e.email.trim().toLowerCase() !== targetEmail,
        );
      }
      const nextEntry = {
        email: contact.email,
        email_of: contact.email_of,
        is_verified: contact.is_verified,
        first_name: contact.first_name ?? undefined,
        last_name: contact.last_name ?? undefined,
        is_reachable: contact.is_reachable,
      };
      const idx = current.findIndex(
        (e) => e.email.trim().toLowerCase() === targetEmail,
      );
      if (idx >= 0) {
        return current.map((e, i) => (i === idx ? { ...e, ...nextEntry } : e));
      }
      return [...current, nextEntry];
    };

    const enrichRealtimeEmail = (
      incoming: EmailProspect,
      existing?: EmailProspect,
    ): EmailProspect => {
      const matchedCompany = companiesRef.current.find(
        (c) => c.id === incoming.company_id,
      );
      const companyName =
        incoming.company_name && incoming.company_name !== "Target Outreach"
          ? incoming.company_name
          : matchedCompany?.name ||
            existing?.company_name ||
            "Target Outreach";
      const companyDomain =
        incoming.company_domain ||
        matchedCompany?.domain ||
        existing?.company_domain ||
        "";
      return {
        ...incoming,
        company_name: companyName,
        company_domain: companyDomain,
      };
    };

    const unsubscribe = subscribeToProspectingRealtime(
      () => orgIdRef.current,
      {
        onCompanyChange: (changedCompany, eventType) => {
          let hydratedCompany = changedCompany;
          let shouldFetchContacts = false;

          if (eventType !== "DELETE") {
            const buffered = pendingContactsRef.current.get(changedCompany.id);
            if (buffered && buffered.length > 0) {
              let mergedEmails = hydratedCompany.emails;
              for (const item of buffered) {
                mergedEmails = mergeContactIntoList(mergedEmails, item, "INSERT");
              }
              hydratedCompany = { ...hydratedCompany, emails: mergedEmails };
              pendingContactsRef.current.delete(changedCompany.id);
            }

            const existsInState = companiesRef.current.some(
              (c) => c.id === changedCompany.id,
            );
            if (
              !existsInState &&
              (!hydratedCompany.emails || hydratedCompany.emails.length === 0)
            ) {
              shouldFetchContacts = true;
            }
          }

          setCompanies((prev) => {
            if (eventType === "DELETE") {
              pendingContactsRef.current.delete(changedCompany.id);
              return prev.filter((c) => c.id !== changedCompany.id);
            }
            const exists = prev.some((c) => c.id === hydratedCompany.id);
            if (exists) {
              return prev.map((c) =>
                c.id === hydratedCompany.id
                  ? mergeCompanyUpdate(c, hydratedCompany)
                  : c,
              );
            }
            return [hydratedCompany, ...prev];
          });

          setSelectedCompany((prev) => {
            if (!prev || prev.id !== changedCompany.id) return prev;
            if (eventType === "DELETE") return null;
            return mergeCompanyUpdate(prev, hydratedCompany);
          });

          if (shouldFetchContacts) {
            void fetchContactsForCompany(changedCompany.id).then((fetched) => {
              if (!fetched || fetched.length === 0) return;
              const applyFetched = (existingEmails: CompanyProspect["emails"]) => {
                let nextEmails = existingEmails;
                for (const item of fetched) {
                  nextEmails = mergeContactIntoList(nextEmails, item, "INSERT");
                }
                return nextEmails;
              };
              setCompanies((prev) =>
                prev.map((c) =>
                  c.id === changedCompany.id
                    ? { ...c, emails: applyFetched(c.emails) }
                    : c,
                ),
              );
              setSelectedCompany((prev) =>
                prev && prev.id === changedCompany.id
                  ? { ...prev, emails: applyFetched(prev.emails) }
                  : prev,
              );
            });
          }
        },
        onContactChange: (contact, eventType) => {
          const companyInState = companiesRef.current.some(
            (c) => c.id === contact.company_id,
          );
          if (!companyInState) {
            const existingBuffered =
              pendingContactsRef.current.get(contact.company_id) || [];
            const targetLower = contact.email.trim().toLowerCase();
            if (eventType === "DELETE") {
              const filtered = existingBuffered.filter(
                (item) => item.email.trim().toLowerCase() !== targetLower,
              );
              if (filtered.length > 0) {
                pendingContactsRef.current.set(contact.company_id, filtered);
              } else {
                pendingContactsRef.current.delete(contact.company_id);
              }
            } else {
              const idx = existingBuffered.findIndex(
                (item) => item.email.trim().toLowerCase() === targetLower,
              );
              const updatedBuffered =
                idx >= 0
                  ? existingBuffered.map((item, i) => (i === idx ? contact : item))
                  : [...existingBuffered, contact];
              pendingContactsRef.current.set(contact.company_id, updatedBuffered);
            }
          }

          setCompanies((prev) =>
            prev.map((c) =>
              c.id === contact.company_id
                ? {
                    ...c,
                    emails: mergeContactIntoList(c.emails, contact, eventType),
                  }
                : c,
            ),
          );

          setSelectedCompany((prev) =>
            prev && prev.id === contact.company_id
              ? {
                  ...prev,
                  emails: mergeContactIntoList(prev.emails, contact, eventType),
                }
              : prev,
          );
        },
        onEmailChange: (changedEmail, eventType) => {
          setEmails((prev) => {
            if (eventType === "DELETE") {
              return prev.filter((e) => e.id !== changedEmail.id);
            }
            const existingById = prev.find((e) => e.id === changedEmail.id);
            const enriched = enrichRealtimeEmail(changedEmail, existingById);
            const nextList = existingById
              ? prev.map((e) => (e.id === enriched.id ? enriched : e))
              : [enriched, ...prev];
            return dedupeEmailsByCompany(nextList);
          });

          setSelectedEmail((prev) => {
            if (!prev || prev.id !== changedEmail.id) return prev;
            if (eventType === "DELETE") return null;
            return enrichRealtimeEmail(changedEmail, prev);
          });
        },
        onProfileChange: (profileRow) => {
          if (!targetMemberId && profileRow?.selected_country !== undefined) {
            setSelectedCountry(profileRow.selected_country || null);
          }
        },
        onReconnect: () => {
          void loadData();
        },
      },
      () => targetMemberId || currentUserId,
    );

    return () => {
      unsubscribe();
    };
  }, [orgId, targetMemberId, currentUserId, loadData]);

  // Subscribe to backend ARQ job webhook events and trigger native mobile OS notifications (not in-app banner, not Google services)
  useEffect(() => {
    void ensureMobileNotificationPermissions();
  }, []);

  useEffect(() => {
    if (!orgId) return;

    const isFailureStatus = (status: string) =>
      status === "failed" ||
      status === "not_done" ||
      status === "cancelled" ||
      status === "timeout" ||
      status === "error";

    const handleReconnectSync = async () => {
      const jobId = activeSearchJobIdRef.current;
      if (!jobId) return;
      const info = await fetchJobStatus(jobId);
      if (!info) return;
      const st = String(info.status || "").toLowerCase();
      if (st === "done") {
        activeSearchJobIdRef.current = null;
        setIsFindingCompanies(false);
        setSearchError(null);
        void loadData();
      } else if (isFailureStatus(st)) {
        const errMsg =
          info.error || "Company search timed out or failed. Please try again.";
        activeSearchJobIdRef.current = null;
        setIsFindingCompanies(false);
        setSearchError(errMsg);
        pushAppNotification("error", errMsg);
      }
    };

    const unsubscribeWebhooks = subscribeToJobWebhooks(
      orgId,
      (event) => {
        if (event.task_name === "search_companies_arq_task") {
          // Scope search lifecycle events strictly per user (never block or affect other users in the same org)
          if (event.user_id && currentUserId && event.user_id !== currentUserId) {
            return;
          }
          if (event.status === "started") {
            setIsFindingCompanies(true);
            setSearchError(null);
            if (event.job_id) {
              activeSearchJobIdRef.current = event.job_id;
            }
            void sendMobileJobNotification(
              "Company Search Started",
              event.message ||
                "Company search started. Discovering target companies...",
            );
          } else if (event.status === "done") {
            activeSearchJobIdRef.current = null;
            setIsFindingCompanies(false);
            setSearchError(null);
            void sendMobileJobNotification(
              "Company Search Completed",
              event.message ||
                "Company search completed! Discovered companies are ready for review.",
            );
            pushAppNotification(
              "success",
              event.message ||
                "Company search completed! Discovered companies are ready for review.",
            );
            void loadData();
          } else if (isFailureStatus(event.status)) {
            const errMsg =
              event.message ||
              "Company search timed out or failed. Please try again.";
            activeSearchJobIdRef.current = null;
            setIsFindingCompanies(false);
            setSearchError(errMsg);
            pushAppNotification("error", errMsg);
            void sendMobileJobNotification("Company Search Failed", errMsg);
          }
        } else if (event.task_name === "write_email_arq_task") {
          if (event.user_id && currentUserId && event.user_id !== currentUserId) {
            return;
          }
          if (event.status === "started") {
            void sendMobileJobNotification(
              "Email Generation Started",
              event.message || "Outreach email generation started...",
            );
          } else if (event.status === "done") {
            void sendMobileJobNotification(
              "Email Draft Ready",
              event.message ||
                "Outreach email draft generated and ready for review!",
            );
            void loadData();
          } else if (isFailureStatus(event.status)) {
            const errMsg =
              event.message ||
              "Outreach email generation timed out or failed. Please try again.";
            pushAppNotification("error", errMsg);
            void sendMobileJobNotification("Email Generation Failed", errMsg);
            void loadData();
          }
        } else if (event.task_name === "send_email_arq_task") {
          if (event.user_id && currentUserId && event.user_id !== currentUserId) {
            return;
          }
          if (event.status === "started") {
            setEmails((prev) =>
              prev.map((e) =>
                (event.email_id && e.id === event.email_id) ||
                (!event.email_id && event.company_id && e.company_id === event.company_id)
                  ? { ...e, status: "approved" }
                  : e,
              ),
            );
            setSelectedEmail((prev) => {
              if (!prev) return prev;
              if (
                (event.email_id && prev.id === event.email_id) ||
                (!event.email_id && event.company_id && prev.company_id === event.company_id)
              ) {
                return { ...prev, status: "approved" };
              }
              return prev;
            });
            pushAppNotification(
              "success",
              event.message || "Sending outreach email...",
            );
          } else if (event.status === "done") {
            const nowIso = new Date().toISOString();
            setEmails((prev) =>
              prev.map((e) =>
                (event.email_id && e.id === event.email_id) ||
                (!event.email_id && event.company_id && e.company_id === event.company_id)
                  ? { ...e, status: "sent", sent_at: nowIso }
                  : e,
              ),
            );
            setSelectedEmail((prev) => {
              if (!prev) return prev;
              if (
                (event.email_id && prev.id === event.email_id) ||
                (!event.email_id && event.company_id && prev.company_id === event.company_id)
              ) {
                return { ...prev, status: "sent", sent_at: nowIso };
              }
              return prev;
            });
            void sendMobileJobNotification(
              "Outreach Email Sent",
              event.message || "Outreach email sent successfully!",
            );
            pushAppNotification(
              "success",
              event.message || "Outreach email sent successfully!",
            );
            void loadData();
          } else if (isFailureStatus(event.status)) {
            setEmails((prev) =>
              prev.map((e) =>
                (event.email_id && e.id === event.email_id) ||
                (!event.email_id && event.company_id && e.company_id === event.company_id)
                  ? { ...e, status: "draft" }
                  : e,
              ),
            );
            setSelectedEmail((prev) => {
              if (!prev) return prev;
              if (
                (event.email_id && prev.id === event.email_id) ||
                (!event.email_id && event.company_id && prev.company_id === event.company_id)
              ) {
                return { ...prev, status: "draft" };
              }
              return prev;
            });
            void sendMobileJobNotification(
              "Email Send Failed",
              event.message || "Failed to send outreach email.",
            );
            pushAppNotification(
              "error",
              event.message || "Failed to send outreach email.",
            );
            void loadData();
          }
        } else if (
          event.task_name === "email_reply_detected" ||
          event.task_name === "check_email_replies_arq_task"
        ) {
          if (event.user_id && currentUserId && event.user_id !== currentUserId) {
            return;
          }
          if (event.status === "done") {
            if (event.task_name === "email_reply_detected") {
              const updateWithReply = (e: EmailProspect): EmailProspect => {
                const matches =
                  (event.email_id && e.id === event.email_id) ||
                  (!event.email_id && event.company_id && e.company_id === event.company_id);
                if (!matches) return e;
                const incomingReplies =
                  event.replies && event.replies.length > 0
                    ? event.replies
                    : [
                        ...(e.replies || []),
                        {
                          id: `reply-${e.id}-${Date.now()}`,
                          sender: event.reply_from || e.recipient_email || "Prospect",
                          subject: event.reply_subject || `Re: ${e.subject}`,
                          snippet: event.reply_snippet || event.message || "Reply received.",
                          date: event.replied_at || new Date().toISOString(),
                        },
                      ];
                const nextCount =
                  typeof event.reply_count === "number" && event.reply_count > 0
                    ? event.reply_count
                    : incomingReplies.length;
                return {
                  ...e,
                  status: "replied",
                  reply_count: nextCount,
                  reply_from: event.reply_from ?? e.reply_from,
                  reply_subject: event.reply_subject ?? e.reply_subject,
                  reply_snippet: event.reply_snippet ?? e.reply_snippet,
                  replied_at: event.replied_at ?? new Date().toISOString(),
                  replies: incomingReplies,
                };
              };
              setEmails((prev) => prev.map(updateWithReply));
              setSelectedEmail((prev) => (prev ? updateWithReply(prev) : prev));
            }
            void sendMobileJobNotification(
              "Prospect Response Received!",
              event.message || "A new reply was received to your outreach email!",
            );
            pushAppNotification(
              "success",
              event.message || "New reply received from prospect!",
            );
            void loadData();
          }
        }
      },
      () => {
        void handleReconnectSync();
      },
    );

    return () => {
      unsubscribeWebhooks();
    };
  }, [orgId, currentUserId, loadData, pushAppNotification]);

  const handleInitiateCompanyFinder = async () => {
    if (isFindingCompanies) return;
    if (isSavingCountry) {
      pushAppNotification(
        "error",
        "Saving your selected country. Please wait a moment and try again.",
      );
      return;
    }
    if (!selectedCountry?.trim()) {
      pushAppNotification(
        "error",
        "Please select a target country before searching for companies.",
      );
      return;
    }
    try {
      const status = await checkUserOnboardingStatus();
      if (status.targetRoute !== "/home") {
        router.replace(status.targetRoute as any);
        return;
      }
    } catch {
      router.replace("/profile-setup");
      return;
    }
    setSearchError(null);
    setIsFindingCompanies(true);

    try {
      const res = await initiateCompanyFinder(undefined, orgId || undefined);
      if (res.job_id) {
        activeSearchJobIdRef.current = res.job_id;
      }
      if (res.status === "already_running") {
        setIsFindingCompanies(true);
        setSearchError(null);
        pushAppNotification(
          "success",
          res.message || "A company search is already in progress for your account.",
        );
      } else if (res.status === "threshold_met") {
        activeSearchJobIdRef.current = null;
        setIsFindingCompanies(false);
        setSearchError(null);
        void sendMobileJobNotification(
          "Company Queue Full",
          "Threshold met! Target pending prospects are already available.",
        );
        void loadData();
      } else if (res.status === "error") {
        const errMsg =
          res.message || "Company search failed to start. Please try again.";
        activeSearchJobIdRef.current = null;
        setIsFindingCompanies(false);
        setSearchError(errMsg);
        pushAppNotification("error", errMsg);
        void sendMobileJobNotification("Company Search Error", errMsg);
      }
    } catch (err: any) {
      const errMsg =
        err?.message || "Failed to initiate company search. Please try again.";
      activeSearchJobIdRef.current = null;
      setIsFindingCompanies(false);
      setSearchError(errMsg);
      pushAppNotification("error", errMsg);
      void sendMobileJobNotification("Company Search Error", errMsg);
    }
  };

  // Emails are available for all accepted/sent/replied companies
  const acceptedCompanyStatuses = new Set([
    "approved",
    "email_drafted",
    "pending_send_approval",
    "sent",
    "replied",
  ]);
  const approvedCompanyIds = new Set(
    companies
      .filter((c) => acceptedCompanyStatuses.has(c.status))
      .map((c) => c.id),
  );

  // Filter Companies by section: Pending, Approved, Rejected
  const filteredCompanies = companies.filter((c) => {
    if (companyFilter === "rejected") return c.status === "rejected";
    if (companyFilter === "approved") return acceptedCompanyStatuses.has(c.status);
    if (companyFilter === "pending") {
      return (
        c.status === "pending_review" ||
        c.status === "discovered" ||
        c.status === "enriched"
      );
    }
    return false;
  });

  // Deduplicate emails by company_id so that each approved company has at most ONE email draft card in the outreach section
  const approvedEmails = useMemo(() => {
    const map = new Map<string, EmailProspect>();
    const filtered = emails.filter(
      (e) => approvedCompanyIds.size === 0 || approvedCompanyIds.has(e.company_id),
    );

    const getStatusPriority = (status: string) => {
      if (status === "sent" || status === "replied") return 3;
      if (status === "sending" || status === "approved") return 2;
      return 1;
    };

    for (const email of filtered) {
      const key = email.company_id || email.id;
      const existing = map.get(key);
      if (!existing || getStatusPriority(email.status) > getStatusPriority(existing.status)) {
        map.set(key, email);
      }
    }
    return Array.from(map.values());
  }, [emails, approvedCompanyIds]);

  // Filter Emails by section: Pending, Sending, Sent
  const filteredEmails = approvedEmails.filter((e) => {
    if (emailFilter === "pending") {
      return e.status === "draft";
    }
    if (emailFilter === "sending") {
      return e.status === "sending" || e.status === "approved";
    }
    if (emailFilter === "sent") {
      return e.status === "sent" || e.status === "replied";
    }
    return false;
  });

  // Count helpers for badges
  const pendingCompaniesCount = companies.filter(
    (c) =>
      c.status === "pending_review" ||
      c.status === "discovered" ||
      c.status === "enriched",
  ).length;
  const rejectedCompaniesCount = companies.filter(
    (c) => c.status === "rejected",
  ).length;
  const approvedCompaniesCount = companies.filter((c) =>
    acceptedCompanyStatuses.has(c.status),
  ).length;

  const pendingEmailsCount = approvedEmails.filter(
    (e) => e.status === "draft",
  ).length;
  const sendingEmailsCount = approvedEmails.filter(
    (e) => e.status === "sending" || e.status === "approved",
  ).length;
  const sentEmailsCount = approvedEmails.filter(
    (e) => e.status === "sent" || e.status === "replied",
  ).length;

  // Handlers for Company Decisions
  const handleAcceptCompany = async (
    company: CompanyProspect,
    selectedEmails?: string[],
  ) => {
    if (processingCompanyId === company.id) return;

    // Guard: once accepted, status cannot be accepted again (rejected companies CAN be accepted)
    const acceptedStatuses = ["approved", "email_drafted", "pending_send_approval", "sent", "replied"];
    if (acceptedStatuses.includes(company.status)) {
      pushAppNotification("error", `${company.name} has already been accepted.`);
      return;
    }

    setProcessingCompanyId(company.id);

    try {
      // Send request immediately to the single backend endpoint.
      // Backend validates pending status, updates DB, triggers email generation agent,
      // and triggers company search workflow if pending < threshold.
      const res = await updateCompanyStatusInDb(company.id, "approved", {
        orgId: orgId || undefined,
        recipientEmails: selectedEmails,
        orgDomain: orgDomain || undefined,
      });

      setCompanies((prev) =>
        prev.map((c) => (c.id === company.id ? { ...c, status: "approved" } : c)),
      );
      setSelectedCompany((prev) =>
        prev && prev.id === company.id ? { ...prev, status: "approved" } : prev,
      );

      pushAppNotification(
        "success",
        res.message || `${company.name} accepted! Outreach email generation started.`,
      );
    } catch (err: any) {
      console.warn("Failed to accept company:", err);
      pushAppNotification(
        "error",
        err?.message || `Failed to accept ${company.name}.`,
      );
      void loadData();
    } finally {
      setProcessingCompanyId(null);
    }
  };

  const handleRejectCompany = async (company: CompanyProspect) => {
    if (processingCompanyId === company.id) return;

    // Immutability guard: once accepted or rejected, status cannot be changed again
    if (company.status === "rejected") {
      pushAppNotification("error", `${company.name} is already rejected.`);
      return;
    }
    const acceptedStatuses = ["approved", "email_drafted", "pending_send_approval", "sent", "replied"];
    if (acceptedStatuses.includes(company.status)) {
      pushAppNotification("error", `${company.name} has already been accepted and cannot be rejected.`);
      return;
    }

    setProcessingCompanyId(company.id);

    try {
      // Send request immediately to the single backend endpoint.
      // Backend validates pending status, updates DB, marks draft emails rejected,
      // and triggers company search workflow if pending < threshold.
      const res = await updateCompanyStatusInDb(company.id, "rejected", {
        orgId: orgId || undefined,
      });

      setCompanies((prev) =>
        prev.map((c) => (c.id === company.id ? { ...c, status: "rejected" } : c)),
      );
      setSelectedCompany((prev) =>
        prev && prev.id === company.id ? { ...prev, status: "rejected" } : prev,
      );

      pushAppNotification(
        "success",
        res.message || `${company.name} rejected.`,
      );
    } catch (err: any) {
      console.warn("Failed to reject company:", err);
      pushAppNotification(
        "error",
        err?.message || `Failed to reject ${company.name}.`,
      );
      void loadData();
    } finally {
      setProcessingCompanyId(null);
    }
  };

  const quotaUserId =
    userRole === "founder" && targetMemberId && targetMemberId.trim()
      ? targetMemberId.trim()
      : currentUserId;

  // Live Realtime updates on organizations & organization_members quota counters
  useEffect(() => {
    if (!orgId || !quotaUserId) return;
    const refreshQuota = () => {
      void fetchUserEmailQuota(orgId, quotaUserId).then((q) => {
        if (q) setEmailQuota(q);
      });
    };
    refreshQuota();
    return subscribeToEmailQuotaRealtime(orgId, quotaUserId, refreshQuota);
  }, [orgId, quotaUserId]);

  const handleSendEmail = async (
    email: EmailProspect,
    selectedRecipients?: string[],
  ) => {
    const recipientCount =
      selectedRecipients && selectedRecipients.length > 0
        ? selectedRecipients.length
        : email.recipient_emails && email.recipient_emails.length > 0
          ? email.recipient_emails.length
          : 1;

    if (emailQuota) {
      if (emailQuota.dailyLimit <= 0) {
        pushAppNotification(
          "error",
          `Email sending is paused due to high spam risk (Domain reputation: ${emailQuota.domainReputation}).`,
        );
        return;
      }
      if (emailQuota.thresholdMet || recipientCount > emailQuota.remainingToday) {
        pushAppNotification(
          "error",
          `Daily email limit reached (${emailQuota.sentToday}/${emailQuota.dailyLimit} sent today, ${emailQuota.remainingToday} remaining).`,
        );
        return;
      }
    }

    // Optimistically move email to the 'Sending' section immediately
    const sendingEmail: EmailProspect = {
      ...email,
      status: "approved",
      recipient_emails: selectedRecipients || email.recipient_emails,
      recipient_email:
        (selectedRecipients && selectedRecipients[0]) || email.recipient_email,
    };

    setEmails((prev) =>
      prev.map((e) => (e.id === email.id ? sendingEmail : e)),
    );
    setSelectedEmail(sendingEmail);
    pushAppNotification("success", "Sending outreach email...");

    try {
      const res = await sendOutreachEmailViaBackend(
        email.id,
        orgId || undefined,
        selectedRecipients,
        email.company_id,
        email.subject,
        email.body,
      );

      // If queued on worker, keep status as 'approved' (Sending section) until worker finishes;
      // if synchronous success, mark 'sent'.
      const nextStatus = res.status === "queued" ? "approved" : "sent";
      const updatedEmail: EmailProspect = {
        ...sendingEmail,
        status: nextStatus,
        recipient_emails: res.recipients_sent || sendingEmail.recipient_emails,
        recipient_email:
          (res.recipients_sent && res.recipients_sent[0]) ||
          sendingEmail.recipient_email,
      };

      setEmails((prev) =>
        prev.map((e) => (e.id === email.id ? updatedEmail : e)),
      );
      setSelectedEmail(updatedEmail);

      pushAppNotification(
        "success",
        res.message || "Sending outreach email...",
      );
      if (orgId && quotaUserId) {
        void fetchUserEmailQuota(orgId, quotaUserId).then((q) => {
          if (q) setEmailQuota(q);
        });
      }
    } catch (err: any) {
      // Revert back to Pending ('draft') if queuing failed
      const revertedEmail: EmailProspect = {
        ...email,
        status: "draft",
      };
      setEmails((prev) =>
        prev.map((e) => (e.id === email.id ? revertedEmail : e)),
      );
      setSelectedEmail(revertedEmail);

      if (orgId && quotaUserId) {
        void fetchUserEmailQuota(orgId, quotaUserId).then((q) => {
          if (q) setEmailQuota(q);
        });
      }

      const rawDetail = err?.response?.data?.detail;
      const errMsg =
        typeof rawDetail === "object" && rawDetail?.message
          ? String(rawDetail.message)
          : typeof rawDetail === "string"
            ? rawDetail
            : err?.message ||
              "Failed to send email. Please verify your SMTP settings.";
      pushAppNotification("error", errMsg);
    }
  };

  const handleRegenerateEmail = async (
    email: EmailProspect,
    feedback?: string,
  ) => {
    if (
      email.status === "sent" ||
      email.status === "replied" ||
      email.status === "sending" ||
      email.status === "approved"
    )
      return;

    try {
      const response = await requestEmailGeneration(email.company_id, {
        targetOrgId: orgId || undefined,
        orgDomain: orgDomain || undefined,
        userId: currentUserId || undefined,
        feedback: feedback?.trim() || undefined,
      });

      if (response && response.status === "error") {
        pushAppNotification(
          "error",
          response.errors?.[0] ||
            response.message ||
            "Could not regenerate outreach email.",
        );
        void loadData();
      }
    } catch (err: any) {
      pushAppNotification(
        "error",
        err?.message || "Failed to reach email regeneration service.",
      );
    }
  };

  const handleSaveEditedEmail = async (
    email: EmailProspect,
    newSubject: string,
    newBody: string,
  ) => {
    const ok = await updateEmailContentInDb(email.id, newSubject, newBody);
    if (!ok) {
      pushAppNotification(
        "error",
        "Failed to save edited email to database.",
      );
      throw new Error("Failed to save edited email to database.");
    }

    setEmails((prev) =>
      prev.map((item) =>
        item.id === email.id
          ? {
              ...item,
              subject: newSubject,
              body: newBody,
              email_body: {
                subject: newSubject,
                body: newBody,
              },
            }
          : item,
      ),
    );
    setSelectedEmail((prev) =>
      prev && prev.id === email.id
        ? {
            ...prev,
            subject: newSubject,
            body: newBody,
            email_body: {
              subject: newSubject,
              body: newBody,
            },
          }
        : prev,
    );

    pushAppNotification(
      "success",
      `Email changes saved for ${email.company_name}.`,
    );
  };

  const renderCompanyItem = ({ item }: { item: CompanyProspect }) => (
    <CompanyCard
      company={item}
      onPress={(comp) => setSelectedCompany(comp)}
      colors={colors}
    />
  );

  const renderEmailItem = ({ item }: { item: EmailProspect }) => (
    <EmailCard
      email={item}
      onPress={(em) => setSelectedEmail(em)}
      colors={colors}
    />
  );

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
      {notification ? (
        <NotificationBanner
          variant={notification.variant}
          message={notification.message}
          onDismiss={() => setNotification(null)}
        />
      ) : null}
      <View style={styles.maxContainer}>
        {/* Top Header */}
        <View
          style={[
            styles.header,
            {
              backgroundColor: colors.surface,
              borderBottomColor: colors.border,
            },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back"
            onPress={() => router.back()}
            hitSlop={8}
            style={({ pressed }) => [
              styles.backButton,
              {
                borderColor: colors.border,
                backgroundColor: colors.surfaceElevated,
                opacity: pressed ? 0.75 : 1,
              },
            ]}
          >
            <ArrowLeft size={16} color={colors.text} strokeWidth={1.75} />
          </Pressable>

          <View style={styles.headerTitleWrap}>
            <View style={styles.headerTitleRow}>
              <Text style={[styles.headerTitle, { color: colors.text }]}>
                {targetMemberName ? `${targetMemberName}'s Prospects` : "Prospecting"}
              </Text>
              <View
                style={[
                  styles.roleBadge,
                  {
                    backgroundColor: colors.surfaceElevated,
                    borderColor: targetMemberName ? colors.primary : colors.border,
                  },
                ]}
              >
                {targetMemberName ? (
                  <User
                    size={11}
                    color={colors.primary}
                    strokeWidth={1.75}
                  />
                ) : userRole === "founder" ? (
                  <ShieldCheck
                    size={11}
                    color={colors.textSecondary}
                    strokeWidth={1.75}
                  />
                ) : (
                  <User
                    size={11}
                    color={colors.textSecondary}
                    strokeWidth={1.75}
                  />
                )}
                <Text
                  style={[
                    styles.roleBadgeText,
                    {
                      color: targetMemberName
                        ? colors.primary
                        : colors.textSecondary,
                    },
                  ]}
                >
                  {targetMemberName
                    ? "Teammate"
                    : userRole === "founder"
                      ? "Founder"
                      : "Member"}
                </Text>
              </View>
            </View>
            <Text
              style={[styles.headerSubtitle, { color: colors.textSecondary }]}
              numberOfLines={1}
            >
              {targetMemberName
                ? `Viewing outreach & companies for ${targetMemberName}`
                : userRole === "founder"
                  ? `${orgName || "Organization"} • My Personal Outreach`
                  : "Assigned Prospects & Outreach Queue"}
            </Text>
          </View>

          <View style={styles.headerRightActions}>
            {targetMemberName && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Switch to My Prospects"
                onPress={() => {
                  setTargetMemberId(null);
                  setTargetMemberName(null);
                }}
                hitSlop={6}
                style={({ pressed }) => [
                  styles.myProspectsPill,
                  {
                    borderColor: colors.border,
                    backgroundColor: colors.surfaceElevated,
                    opacity: pressed ? 0.75 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.myProspectsPillText,
                    { color: colors.primary },
                  ]}
                >
                  My Prospects
                </Text>
              </Pressable>
            )}
          </View>
        </View>

        {/* KPI Metrics Strip */}
        <ProspectingKpiStrip
          activeTab={activeTab}
          pendingCompaniesCount={pendingCompaniesCount}
          approvedCompaniesCount={approvedCompaniesCount}
          rejectedCompaniesCount={rejectedCompaniesCount}
          draftEmailsCount={pendingEmailsCount}
          sendingEmailsCount={sendingEmailsCount}
          sentEmailsCount={sentEmailsCount}
          colors={colors}
        />

        {/* Filter Chips Bar */}
        <View style={styles.filterBarContainer}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.filterScrollContent}
          >
            {activeTab === "companies" ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: companyFilter === "pending" }}
                  onPress={() => setCompanyFilter("pending")}
                  style={[
                    styles.filterChip,
                    companyFilter === "pending"
                      ? {
                          backgroundColor: colors.warningSoft,
                          borderColor: colors.warningBorder,
                        }
                      : {
                          backgroundColor: colors.surface,
                          borderColor: colors.border,
                        },
                  ]}
                >
                  <Clock
                    size={12}
                    strokeWidth={1.75}
                    color={
                      companyFilter === "pending"
                        ? colors.warning
                        : colors.textSecondary
                    }
                  />
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color:
                          companyFilter === "pending"
                            ? colors.warning
                            : colors.textSecondary,
                      },
                    ]}
                  >
                    Pending ({pendingCompaniesCount})
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{
                    selected: companyFilter === "approved",
                  }}
                  onPress={() => setCompanyFilter("approved")}
                  style={[
                    styles.filterChip,
                    companyFilter === "approved"
                      ? {
                          backgroundColor: colors.successSoft,
                          borderColor: colors.successBorder,
                        }
                      : {
                          backgroundColor: colors.surface,
                          borderColor: colors.border,
                        },
                  ]}
                >
                  <CheckCircle2
                    size={12}
                    strokeWidth={1.75}
                    color={
                      companyFilter === "approved"
                        ? colors.success
                        : colors.textSecondary
                    }
                  />
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color:
                          companyFilter === "approved"
                            ? colors.success
                            : colors.textSecondary,
                      },
                    ]}
                  >
                    Approved ({approvedCompaniesCount})
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{
                    selected: companyFilter === "rejected",
                  }}
                  onPress={() => setCompanyFilter("rejected")}
                  style={[
                    styles.filterChip,
                    companyFilter === "rejected"
                      ? {
                          backgroundColor: colors.errorSoft,
                          borderColor: colors.errorBorder,
                        }
                      : {
                          backgroundColor: colors.surface,
                          borderColor: colors.border,
                        },
                  ]}
                >
                  <XCircle
                    size={12}
                    strokeWidth={1.75}
                    color={
                      companyFilter === "rejected"
                        ? colors.error
                        : colors.textSecondary
                    }
                  />
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color:
                          companyFilter === "rejected"
                            ? colors.error
                            : colors.textSecondary,
                      },
                    ]}
                  >
                    Rejected ({rejectedCompaniesCount})
                  </Text>
                </Pressable>
              </>
            ) : (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: emailFilter === "pending" }}
                  onPress={() => setEmailFilter("pending")}
                  style={[
                    styles.filterChip,
                    emailFilter === "pending"
                      ? {
                          backgroundColor: colors.warningSoft,
                          borderColor: colors.warningBorder,
                        }
                      : {
                          backgroundColor: colors.surface,
                          borderColor: colors.border,
                        },
                  ]}
                >
                  <Clock
                    size={12}
                    strokeWidth={1.75}
                    color={
                      emailFilter === "pending"
                        ? colors.warning
                        : colors.textSecondary
                    }
                  />
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color:
                          emailFilter === "pending"
                            ? colors.warning
                            : colors.textSecondary,
                      },
                    ]}
                  >
                    Pending ({pendingEmailsCount})
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: emailFilter === "sending" }}
                  onPress={() => setEmailFilter("sending")}
                  style={[
                    styles.filterChip,
                    emailFilter === "sending"
                      ? {
                          backgroundColor: colors.primarySoft,
                          borderColor: colors.primaryBorder,
                        }
                      : {
                          backgroundColor: colors.surface,
                          borderColor: colors.border,
                        },
                  ]}
                >
                  <Send
                    size={12}
                    strokeWidth={1.75}
                    color={
                      emailFilter === "sending"
                        ? colors.primary
                        : colors.textSecondary
                    }
                  />
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color:
                          emailFilter === "sending"
                            ? colors.primary
                            : colors.textSecondary,
                      },
                    ]}
                  >
                    Sending ({sendingEmailsCount})
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: emailFilter === "sent" }}
                  onPress={() => setEmailFilter("sent")}
                  style={[
                    styles.filterChip,
                    emailFilter === "sent"
                      ? {
                          backgroundColor: colors.successSoft,
                          borderColor: colors.successBorder,
                        }
                      : {
                          backgroundColor: colors.surface,
                          borderColor: colors.border,
                        },
                  ]}
                >
                  <CheckCircle2
                    size={12}
                    strokeWidth={1.75}
                    color={
                      emailFilter === "sent"
                        ? colors.success
                        : colors.textSecondary
                    }
                  />
                  <Text
                    style={[
                      styles.filterChipText,
                      {
                        color:
                          emailFilter === "sent"
                            ? colors.success
                            : colors.textSecondary,
                      },
                    ]}
                  >
                    Sent ({sentEmailsCount})
                  </Text>
                </Pressable>
              </>
            )}
          </ScrollView>
        </View>

        {/* Target Country Selector (persisted in user_profiles; backend queries DB directly) */}
        {activeTab === "companies" && !targetMemberName ? (
          <View style={styles.countrySelectContainer}>
            <CountrySelectField
              countries={countries}
              selectedCountry={selectedCountry}
              isLoadingCountries={isLoadingCountries}
              isSaving={isSavingCountry}
              countriesError={countriesError}
              disabled={isFindingCompanies}
              onSelectCountry={handleSelectCountry}
              onRetryFetchCountries={() => void loadCountries(true)}
            />
          </View>
        ) : null}

        {/* Main List Content */}
        {isLoading ? (
          <View style={styles.centerContainer}>
            <ActivityIndicator size="large" color={colors.primary} />
          </View>
        ) : activeTab === "companies" ? (
          <FlatList
            data={filteredCompanies}
            keyExtractor={(item) => item.id}
            renderItem={renderCompanyItem}
            contentContainerStyle={styles.listContent}
            ListEmptyComponent={
              <View
                style={[
                  styles.emptyContainer,
                  {
                    backgroundColor: colors.surface,
                    borderColor: colors.border,
                  },
                ]}
              >
                <View
                  style={[
                    styles.emptyIconCircle,
                    {
                      backgroundColor: colors.surfaceElevated,
                      borderColor: colors.border,
                    },
                  ]}
                >
                  <Building2
                    size={22}
                    color={colors.textSecondary}
                    strokeWidth={1.75}
                  />
                </View>
                <Text style={[styles.emptyTitle, { color: colors.text }]}>
                  {companyFilter === "pending" && searchError
                    ? "Company Search Interrupted"
                    : companyFilter === "approved"
                      ? "No Accepted Companies"
                      : companyFilter === "rejected"
                        ? "No Rejected Companies"
                        : "No Companies Found"}
                </Text>
                <Text
                  style={[
                    styles.emptySubtitle,
                    {
                      color:
                        companyFilter === "pending" && searchError
                          ? colors.error
                          : colors.textSecondary,
                    },
                  ]}
                >
                  {companyFilter === "approved"
                    ? "Companies you accept from the Pending tab will appear here."
                    : companyFilter === "rejected"
                      ? "Companies you reject will appear here."
                      : searchError
                        ? searchError
                        : companies.length === 0
                          ? selectedCountry
                            ? `Your prospect pipeline is currently empty. Initiate company search to discover and verify companies in ${selectedCountry}.`
                            : "Select a target country above, then initiate company search to discover and verify target companies."
                          : userRole === "founder"
                            ? `No organization companies match the selected "${companyFilter}" filter.`
                            : `No assigned companies match the "${companyFilter}" filter.`}
                </Text>

                {companyFilter === "pending" ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={searchError ? "Try Again" : "Initiate Company Finder"}
                    disabled={isFindingCompanies}
                    onPress={handleInitiateCompanyFinder}
                    style={({ pressed }) => [
                      styles.initiateFinderBtn,
                      {
                        backgroundColor: isFindingCompanies
                          ? colors.surfaceElevated
                          : colors.primary,
                        borderColor: isFindingCompanies
                          ? colors.border
                          : colors.primary,
                        opacity: isFindingCompanies ? 0.65 : pressed ? 0.85 : 1,
                      },
                    ]}
                  >
                    {isFindingCompanies ? (
                      <>
                        <ActivityIndicator size="small" color={colors.primary} />
                        <Text
                          style={[
                            styles.initiateFinderBtnText,
                            { color: colors.textSecondary },
                          ]}
                        >
                          Searching for Prospects...
                        </Text>
                      </>
                    ) : searchError ? (
                      <>
                        <RefreshCw
                          size={15}
                          color={colors.onPrimary}
                          strokeWidth={1.75}
                        />
                        <Text
                          style={[
                            styles.initiateFinderBtnText,
                            { color: colors.onPrimary },
                          ]}
                        >
                          Try Again
                        </Text>
                      </>
                    ) : (
                      <>
                        <Sparkles
                          size={15}
                          color={colors.onPrimary}
                          strokeWidth={1.75}
                        />
                        <Text
                          style={[
                            styles.initiateFinderBtnText,
                            { color: colors.onPrimary },
                          ]}
                        >
                          Fetch Companies
                        </Text>
                      </>
                    )}
                  </Pressable>
                ) : null}
              </View>
            }
          />
        ) : (
          <FlatList
            data={filteredEmails}
            keyExtractor={(item) => item.id}
            renderItem={renderEmailItem}
            contentContainerStyle={styles.listContent}
            ListEmptyComponent={
              <View
                style={[
                  styles.emptyContainer,
                  {
                    backgroundColor: colors.surface,
                    borderColor: colors.border,
                  },
                ]}
              >
                <View
                  style={[
                    styles.emptyIconCircle,
                    {
                      backgroundColor: colors.surfaceElevated,
                      borderColor: colors.border,
                    },
                  ]}
                >
                  <Mail
                    size={22}
                    color={colors.textSecondary}
                    strokeWidth={1.75}
                  />
                </View>
                <Text style={[styles.emptyTitle, { color: colors.text }]}>
                  No Outreach Drafts Found
                </Text>
                <Text
                  style={[
                    styles.emptySubtitle,
                    { color: colors.textSecondary },
                  ]}
                >
                  {userRole === "founder"
                    ? `Outreach email drafts appear once target companies are approved. No drafts currently match "${emailFilter}".`
                    : `Outreach drafts for your approved companies under "${emailFilter}".`}
                </Text>
              </View>
            }
          />
        )}

        {/* Bottom Navigation Bar: Companies vs Emails */}
        <View
          style={[
            styles.bottomTabBarContainer,
            {
              backgroundColor: colors.surface,
              borderTopColor: colors.border,
            },
          ]}
        >
          <View
            accessibilityRole="tablist"
            style={[
              styles.bottomTabBarInner,
              {
                backgroundColor: colors.surfaceElevated,
                borderColor: colors.border,
              },
            ]}
          >
            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: activeTab === "companies" }}
              onPress={() => setActiveTab("companies")}
              style={[
                styles.bottomTabButton,
                activeTab === "companies"
                  ? [
                      styles.activeBottomTabButton,
                      {
                        backgroundColor: colors.surface,
                        borderColor: colors.border,
                      },
                    ]
                  : null,
              ]}
            >
              <Building2
                size={15}
                strokeWidth={1.75}
                color={
                  activeTab === "companies"
                    ? colors.text
                    : colors.textSecondary
                }
              />
              <Text
                style={[
                  styles.bottomTabButtonText,
                  {
                    color:
                      activeTab === "companies"
                        ? colors.text
                        : colors.textSecondary,
                    fontFamily:
                      activeTab === "companies"
                        ? "DMSansSemiBold"
                        : "DMSansMedium",
                  },
                ]}
              >
                Companies
              </Text>
              <View
                style={[
                  styles.bottomTabBadge,
                  activeTab === "companies"
                    ? {
                        backgroundColor: colors.primarySoft,
                        borderColor: colors.primaryBorder,
                      }
                    : {
                        backgroundColor: colors.surface,
                        borderColor: colors.border,
                      },
                ]}
              >
                <Text
                  style={[
                    styles.bottomTabBadgeText,
                    {
                      color:
                        activeTab === "companies"
                          ? colors.primary
                          : colors.textSecondary,
                    },
                  ]}
                >
                  {companies.length}
                </Text>
              </View>
            </Pressable>

            <Pressable
              accessibilityRole="tab"
              accessibilityState={{ selected: activeTab === "emails" }}
              onPress={() => setActiveTab("emails")}
              style={[
                styles.bottomTabButton,
                activeTab === "emails"
                  ? [
                      styles.activeBottomTabButton,
                      {
                        backgroundColor: colors.surface,
                        borderColor: colors.border,
                      },
                    ]
                  : null,
              ]}
            >
              <Mail
                size={15}
                strokeWidth={1.75}
                color={
                  activeTab === "emails" ? colors.text : colors.textSecondary
                }
              />
              <Text
                style={[
                  styles.bottomTabButtonText,
                  {
                    color:
                      activeTab === "emails"
                        ? colors.text
                        : colors.textSecondary,
                    fontFamily:
                      activeTab === "emails"
                        ? "DMSansSemiBold"
                        : "DMSansMedium",
                  },
                ]}
              >
                Outreach
              </Text>
              <View
                style={[
                  styles.bottomTabBadge,
                  activeTab === "emails"
                    ? {
                        backgroundColor: colors.primarySoft,
                        borderColor: colors.primaryBorder,
                      }
                    : {
                        backgroundColor: colors.surface,
                        borderColor: colors.border,
                      },
                ]}
              >
                <Text
                  style={[
                    styles.bottomTabBadgeText,
                    {
                      color:
                        activeTab === "emails"
                          ? colors.primary
                          : colors.textSecondary,
                    },
                  ]}
                >
                  {approvedEmails.length}
                </Text>
              </View>
            </Pressable>
          </View>
        </View>
      </View>

      {/* Company Detail Modal */}
      <CompanyDetailModal
        visible={Boolean(selectedCompany)}
        company={selectedCompany}
        onClose={() => setSelectedCompany(null)}
        associatedEmail={
          selectedCompany
            ? getAssociatedEmailForCompany(selectedCompany.id)
            : null
        }
        onViewEmail={(email) => {
          setSelectedCompany(null);
          setSelectedEmail(email);
        }}
        onAcceptCompany={handleAcceptCompany}
        onRejectCompany={handleRejectCompany}
      />

      {/* Email Detail Modal */}
      <EmailDetailModal
        visible={Boolean(selectedEmail)}
        email={selectedEmail}
        onClose={() => setSelectedEmail(null)}
        associatedCompany={
          selectedEmail
            ? getAssociatedCompanyForEmail(selectedEmail.company_id)
            : null
        }
        emailQuota={emailQuota}
        onViewCompany={(company) => {
          setSelectedEmail(null);
          setSelectedCompany(company);
        }}
        onSendEmail={handleSendEmail}
        onRegenerateEmail={handleRegenerateEmail}
        onSaveEditedEmail={handleSaveEditedEmail}
      />

      {/* Always-visible Right-Side Pull-Out Quota & Reputation Drawer */}
      <EmailQuotaSideDrawer quota={emailQuota} colors={colors} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  maxContainer: {
    flex: 1,
    width: "100%",
    maxWidth: 680,
    alignSelf: "center",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: tokens.spacing.lg,
    paddingVertical: tokens.spacing.sm + 4,
    borderBottomWidth: 1,
  },
  backButton: {
    width: 34,
    height: 34,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  headerRightActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm,
  },
  iconButton: {
    width: 34,
    height: 34,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  initiateFinderBtn: {
    marginTop: tokens.spacing.sm,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: tokens.spacing.xs + 2,
    paddingHorizontal: tokens.spacing.md + 4,
    paddingVertical: tokens.spacing.sm + 2,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
  },
  initiateFinderBtnText: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.sm,
    lineHeight: 20,
  },
  headerTitleWrap: {
    flex: 1,
    marginHorizontal: tokens.spacing.sm + 4,
  },
  headerTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm,
  },
  roleBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.xs,
    paddingHorizontal: tokens.spacing.sm,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
  },
  roleBadgeText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
  },
  myProspectsPill: {
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
    marginRight: 4,
  },
  myProspectsPillText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    lineHeight: 14,
  },
  headerTitle: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.md,
    lineHeight: 22,
    letterSpacing: -0.2,
  },
  headerSubtitle: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
  },
  kpiRow: {
    flexDirection: "row",
    paddingHorizontal: tokens.spacing.lg,
    paddingTop: tokens.spacing.md,
    paddingBottom: tokens.spacing.xs,
    gap: tokens.spacing.sm,
  },
  kpiCard: {
    flex: 1,
    minWidth: 0,
    overflow: "hidden",
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.xs + 2,
    paddingVertical: tokens.spacing.sm,
    paddingHorizontal: tokens.spacing.sm + 2,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    ...tokens.shadow.sm,
  },
  kpiIconWrap: {
    width: 26,
    height: 26,
    borderRadius: 6,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  kpiTextWrap: {
    flex: 1,
    minWidth: 0,
    justifyContent: "center",
  },
  kpiValue: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.sm,
    lineHeight: 18,
    letterSpacing: -0.2,
  },
  kpiLabel: {
    fontFamily: "DMSans",
    fontSize: 11,
    lineHeight: 14,
  },
  bottomTabBarContainer: {
    borderTopWidth: 1,
    paddingHorizontal: tokens.spacing.lg,
    paddingVertical: tokens.spacing.sm + 2,
  },
  bottomTabBarInner: {
    flexDirection: "row",
    alignItems: "center",
    padding: tokens.spacing.xs,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    gap: tokens.spacing.xs,
  },
  bottomTabButton: {
    flex: 1,
    height: 36,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: tokens.spacing.xs + 2,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: "transparent",
  },
  activeBottomTabButton: {
    ...tokens.shadow.sm,
  },
  bottomTabButtonText: {
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
  },
  bottomTabBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    borderWidth: 1,
    minWidth: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  bottomTabBadgeText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    lineHeight: 14,
  },
  filterBarContainer: {
    paddingVertical: tokens.spacing.sm + 2,
  },
  countrySelectContainer: {
    paddingHorizontal: tokens.spacing.lg,
    paddingBottom: tokens.spacing.sm + 2,
  },
  filterScrollContent: {
    paddingHorizontal: tokens.spacing.lg,
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm,
  },
  filterChip: {
    height: 30,
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.xs + 2,
    paddingHorizontal: tokens.spacing.sm + 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  filterChipText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
  },
  listContent: {
    paddingHorizontal: tokens.spacing.lg,
    paddingTop: tokens.spacing.xs,
    paddingBottom: tokens.spacing.xl,
    gap: tokens.spacing.sm + 4,
  },
  prospectCard: {
    padding: tokens.spacing.md,
    borderRadius: tokens.radius.lg,
    borderWidth: 1,
    gap: tokens.spacing.sm + 2,
    ...tokens.shadow.sm,
  },
  cardHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm + 2,
  },
  avatarIcon: {
    width: 36,
    height: 36,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  cardHeaderInfo: {
    flex: 1,
    gap: 2,
  },
  cardTitle: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.sm,
    lineHeight: 20,
    letterSpacing: -0.1,
  },
  domainRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.xs,
  },
  cardSubtext: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
  },
  cardRightGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.xs + 2,
  },
  compactStatusChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: tokens.spacing.sm,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
  },
  compactStatusDot: {
    width: 6,
    height: 6,
    borderRadius: tokens.radius.full,
  },
  compactStatusText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    lineHeight: 14,
  },
  cardMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.spacing.sm,
    paddingTop: tokens.spacing.sm,
    marginTop: 2,
    borderTopWidth: 1,
  },
  metaPillGroup: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.xs + 2,
    marginRight: tokens.spacing.xs,
  },
  metaInlineItem: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.xs,
    flexShrink: 1,
  },
  cardMetaText: {
    flexShrink: 1,
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
  },
  miniMatchBadge: {
    paddingHorizontal: tokens.spacing.sm,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
    flexShrink: 0,
    alignSelf: "center",
  },
  miniMatchText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    lineHeight: 14,
  },
  emailPreviewBox: {
    padding: tokens.spacing.sm + 2,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    gap: 2,
  },
  emailCardSubject: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.sm,
    lineHeight: 20,
  },
  emailCardSnippet: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs,
    lineHeight: 18,
  },
  centerContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
  },
  emptyContainer: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: tokens.spacing.xl,
    paddingHorizontal: tokens.spacing.lg,
    marginTop: tokens.spacing.sm,
    borderRadius: tokens.radius.lg,
    borderWidth: 1,
    gap: tokens.spacing.sm,
    ...tokens.shadow.sm,
  },
  emptyIconCircle: {
    width: 48,
    height: 48,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: tokens.spacing.xs,
  },
  emptyTitle: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.md,
    lineHeight: 22,
    letterSpacing: -0.2,
  },
  emptySubtitle: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.sm,
    textAlign: "center",
    lineHeight: 20,
    maxWidth: 320,
  },
  cardNeedBanner: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: tokens.spacing.sm,
    paddingHorizontal: tokens.spacing.sm + 2,
    paddingVertical: tokens.spacing.sm,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
  },
  cardNeedText: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs,
    lineHeight: 18,
    flex: 1,
  },
  cardSkillsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: tokens.spacing.xs + 2,
  },
  cardSkillTag: {
    paddingHorizontal: tokens.spacing.sm,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
  },
  cardSkillTagText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
  },
  cardMetaRightGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.xs + 2,
  },
  cardShowDetailBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    paddingHorizontal: tokens.spacing.sm,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
  },
  cardShowDetailText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
  },
});
