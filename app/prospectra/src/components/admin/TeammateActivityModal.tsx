import React, { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useColorScheme,
  View,
} from "react-native";
import {
  Building2,
  CheckCircle2,
  Clock,
  Globe,
  Mail,
  ShieldAlert,
  X,
} from "lucide-react-native";

import { useTheme } from "@/hooks/useTheme";
import { adminService } from "@/services/adminService";
import type { OrgMember, OrgMemberSummary } from "@/types/admin";

interface TeammateActivityModalProps {
  visible: boolean;
  member: OrgMember | null;
  orgId: string | null;
  onClose: () => void;
}

export const TeammateActivityModal: React.FC<TeammateActivityModalProps> = ({
  visible,
  member,
  orgId,
  onClose,
}) => {
  const colors = useTheme();
  const colorScheme = useColorScheme();
  const isDark = colorScheme === "dark";

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<OrgMemberSummary | null>(null);

  useEffect(() => {
    if (!visible || !member) {
      setSummary(null);
      setError(null);
      return;
    }

    let cancelled = false;
    const loadSummary = async () => {
      setLoading(true);
      setError(null);
      try {
        const data = await adminService.fetchMemberSummary(
          member.user_id,
          orgId ?? undefined,
        );
        if (!cancelled) {
          setSummary(data);
        }
      } catch (err: any) {
        if (!cancelled) {
          const detail =
            err?.response?.data?.detail ||
            err?.message ||
            "Failed to load teammate summary";
          setError(String(detail));
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    loadSummary();
    return () => {
      cancelled = true;
    };
  }, [visible, member, orgId]);

  if (!member) return null;

  const memberName =
    summary?.full_name ||
    member.full_name ||
    member.email?.split("@")[0] ||
    "Member";

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <View
          style={[
            styles.modalCard,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
            },
          ]}
        >
          {/* Header */}
          <View style={[styles.headerRow, { borderBottomColor: colors.border }]}>
            <View style={styles.headerInfo}>
              <Text style={[styles.title, { color: colors.text }]}>
                {memberName}&apos;s Stats &amp; Limits
              </Text>
              <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
                {summary?.email || member.email} •{" "}
                {(summary?.role || member.role).toUpperCase()}
              </Text>
            </View>
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [
                styles.closeBtn,
                {
                  backgroundColor: isDark
                    ? "rgba(255,255,255,0.06)"
                    : "rgba(0,0,0,0.05)",
                },
                pressed && { opacity: 0.7 },
              ]}
            >
              <X size={20} color={colors.text} />
            </Pressable>
          </View>

          {loading ? (
            <View style={styles.centerState}>
              <ActivityIndicator size="large" color={colors.primary} />
              <Text style={[styles.loadingText, { color: colors.textSecondary }]}>
                Loading stats from backend...
              </Text>
            </View>
          ) : error ? (
            <View style={styles.centerState}>
              <ShieldAlert size={30} color="#EF4444" />
              <Text style={styles.errorText}>{error}</Text>
            </View>
          ) : summary ? (
            <ScrollView
              contentContainerStyle={styles.scrollContent}
              showsVerticalScrollIndicator={false}
            >
              {/* Targeted Country */}
              <View
                style={[
                  styles.sectionCard,
                  {
                    backgroundColor: isDark
                      ? "rgba(255,255,255,0.03)"
                      : colors.surface,
                    borderColor: colors.border,
                  },
                ]}
              >
                <View style={styles.sectionHeader}>
                  <Globe size={16} color={colors.primary} />
                  <Text style={[styles.sectionTitle, { color: colors.text }]}>
                    Targeted Country
                  </Text>
                </View>
                <Text style={[styles.countryValue, { color: colors.text }]}>
                  {summary.targeted_country || "Not set"}
                </Text>
              </View>

              {/* Companies Counts */}
              <View
                style={[
                  styles.sectionCard,
                  {
                    backgroundColor: isDark
                      ? "rgba(255,255,255,0.03)"
                      : colors.surface,
                    borderColor: colors.border,
                  },
                ]}
              >
                <View style={styles.sectionHeader}>
                  <Building2 size={16} color={colors.primary} />
                  <Text style={[styles.sectionTitle, { color: colors.text }]}>
                    Companies Overview
                  </Text>
                </View>

                <View style={styles.statsGrid}>
                  <View
                    style={[
                      styles.statBox,
                      {
                        borderColor: "rgba(217, 119, 6, 0.3)",
                        backgroundColor: "rgba(217, 119, 6, 0.08)",
                      },
                    ]}
                  >
                    <Clock size={14} color="#D97706" />
                    <Text style={[styles.statNumber, { color: "#D97706" }]}>
                      {summary.pending_companies_count}
                    </Text>
                    <Text style={[styles.statLabel, { color: colors.textSecondary }]}>
                      Pending
                    </Text>
                  </View>

                  <View
                    style={[
                      styles.statBox,
                      {
                        borderColor: "rgba(16, 185, 129, 0.3)",
                        backgroundColor: "rgba(16, 185, 129, 0.08)",
                      },
                    ]}
                  >
                    <CheckCircle2 size={14} color="#10B981" />
                    <Text style={[styles.statNumber, { color: "#10B981" }]}>
                      {summary.approved_companies_count}
                    </Text>
                    <Text style={[styles.statLabel, { color: colors.textSecondary }]}>
                      Approved
                    </Text>
                  </View>

                  <View
                    style={[
                      styles.statBox,
                      {
                        borderColor: colors.border,
                        backgroundColor: isDark
                          ? "rgba(255,255,255,0.02)"
                          : "rgba(0,0,0,0.02)",
                      },
                    ]}
                  >
                    <Text style={[styles.statNumber, { color: colors.text }]}>
                      {summary.rejected_companies_count}
                    </Text>
                    <Text style={[styles.statLabel, { color: colors.textSecondary }]}>
                      Rejected
                    </Text>
                  </View>

                  <View
                    style={[
                      styles.statBox,
                      {
                        borderColor: colors.border,
                        backgroundColor: isDark
                          ? "rgba(255,255,255,0.02)"
                          : "rgba(0,0,0,0.02)",
                      },
                    ]}
                  >
                    <Text style={[styles.statNumber, { color: colors.text }]}>
                      {summary.replied_companies_count}
                    </Text>
                    <Text style={[styles.statLabel, { color: colors.textSecondary }]}>
                      Replied
                    </Text>
                  </View>
                </View>
              </View>

              {/* Daily Email Limit & Outreach Counts */}
              <View
                style={[
                  styles.sectionCard,
                  {
                    backgroundColor: isDark
                      ? "rgba(255,255,255,0.03)"
                      : colors.surface,
                    borderColor: colors.border,
                  },
                ]}
              >
                <View style={styles.sectionHeader}>
                  <Mail size={16} color={colors.primary} />
                  <Text style={[styles.sectionTitle, { color: colors.text }]}>
                    Email Quota &amp; Outreach Counts
                  </Text>
                </View>

                <View style={styles.quotaRow}>
                  <Text style={[styles.quotaLabel, { color: colors.textSecondary }]}>
                    Daily Email Limit
                  </Text>
                  <Text style={[styles.quotaValue, { color: colors.text }]}>
                    {summary.daily_email_limit} / day
                  </Text>
                </View>
                <View style={styles.quotaRow}>
                  <Text style={[styles.quotaLabel, { color: colors.textSecondary }]}>
                    Sent Today
                  </Text>
                  <Text style={[styles.quotaValue, { color: colors.text }]}>
                    {summary.emails_sent_today}
                  </Text>
                </View>
                <View style={styles.quotaRow}>
                  <Text style={[styles.quotaLabel, { color: colors.textSecondary }]}>
                    Remaining Today
                  </Text>
                  <Text style={[styles.quotaValue, { color: colors.primary }]}>
                    {summary.emails_remaining_today}
                  </Text>
                </View>

                {summary.domain_reputation && (
                  <View style={styles.quotaRow}>
                    <Text style={[styles.quotaLabel, { color: colors.textSecondary }]}>
                      Domain Reputation
                    </Text>
                    <Text style={[styles.quotaValue, { color: colors.text }]}>
                      {summary.domain_reputation}
                    </Text>
                  </View>
                )}

                <View style={[styles.divider, { backgroundColor: colors.border }]} />

                <View style={styles.statsGrid}>
                  <View
                    style={[
                      styles.statBox,
                      {
                        borderColor: colors.border,
                        backgroundColor: isDark
                          ? "rgba(255,255,255,0.02)"
                          : "rgba(0,0,0,0.02)",
                      },
                    ]}
                  >
                    <Text style={[styles.statNumber, { color: colors.text }]}>
                      {summary.draft_emails_count}
                    </Text>
                    <Text style={[styles.statLabel, { color: colors.textSecondary }]}>
                      Drafts
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.statBox,
                      {
                        borderColor: colors.border,
                        backgroundColor: isDark
                          ? "rgba(255,255,255,0.02)"
                          : "rgba(0,0,0,0.02)",
                      },
                    ]}
                  >
                    <Text style={[styles.statNumber, { color: colors.text }]}>
                      {summary.sent_emails_count}
                    </Text>
                    <Text style={[styles.statLabel, { color: colors.textSecondary }]}>
                      Total Sent
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.statBox,
                      {
                        borderColor: colors.border,
                        backgroundColor: isDark
                          ? "rgba(255,255,255,0.02)"
                          : "rgba(0,0,0,0.02)",
                      },
                    ]}
                  >
                    <Text style={[styles.statNumber, { color: colors.text }]}>
                      {summary.replied_emails_count}
                    </Text>
                    <Text style={[styles.statLabel, { color: colors.textSecondary }]}>
                      Email Replies
                    </Text>
                  </View>
                </View>
              </View>

              <Text style={[styles.privacyNote, { color: colors.textSecondary }]}>
                Only aggregated counts, email limits, and targeted country are shown.
                Company descriptions and email contents remain private.
              </Text>
            </ScrollView>
          ) : null}
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.65)",
    justifyContent: "flex-end",
  },
  modalCard: {
    maxHeight: "85%",
    minHeight: 420,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderWidth: 1,
    paddingTop: 16,
    paddingHorizontal: 20,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingBottom: 12,
    borderBottomWidth: 1,
    marginBottom: 14,
  },
  headerInfo: {
    flex: 1,
  },
  title: {
    fontSize: 18,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 12,
    marginTop: 2,
  },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  centerState: {
    padding: 40,
    alignItems: "center",
    justifyContent: "center",
    gap: 12,
  },
  loadingText: {
    fontSize: 13,
  },
  errorText: {
    color: "#EF4444",
    fontSize: 13,
    textAlign: "center",
  },
  scrollContent: {
    paddingBottom: 28,
    gap: 12,
  },
  sectionCard: {
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginBottom: 10,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: "700",
  },
  countryValue: {
    fontSize: 16,
    fontWeight: "600",
  },
  statsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  statBox: {
    flexGrow: 1,
    minWidth: "45%",
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: "center",
    gap: 3,
  },
  statNumber: {
    fontSize: 20,
    fontWeight: "700",
  },
  statLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  quotaRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: 4,
  },
  quotaLabel: {
    fontSize: 13,
  },
  quotaValue: {
    fontSize: 14,
    fontWeight: "700",
  },
  divider: {
    height: 1,
    marginVertical: 10,
  },
  privacyNote: {
    fontSize: 11,
    textAlign: "center",
    paddingHorizontal: 8,
    marginTop: 2,
  },
});
