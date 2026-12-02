import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  AlertTriangle,
  CheckCircle2,
  Globe,
  LogOut,
  MailWarning,
  RefreshCw,
  ShieldAlert,
  Wrench,
} from "lucide-react-native";

import { tokens } from "../../constants/theme";
import { useTheme } from "../../hooks/useTheme";
import type { OrgVerificationIssue } from "../../services/orgVerificationGuardService";

interface OrgVerificationErrorScreenProps {
  issue: OrgVerificationIssue;
  isFounder: boolean;
  isRechecking: boolean;
  recheckFeedback?: string | null;
  onFixDomain: () => void;
  onFixEmail: () => void;
  onRecheck: () => void;
  onLogout: () => void;
}

export default function OrgVerificationErrorScreen({
  issue,
  isFounder,
  isRechecking,
  recheckFeedback,
  onFixDomain,
  onFixEmail,
  onRecheck,
  onLogout,
}: OrgVerificationErrorScreenProps) {
  const colors = useTheme();

  const bothFailed = !issue.domainVerified && !issue.emailVerified;
  const headerTitle = bothFailed
    ? "Domain & Email Verification Required"
    : !issue.domainVerified
      ? "Domain DNS Not Verified"
      : "Email & SMTP Not Verified";

  const headerSubtitle = bothFailed
    ? "All workspace actions and email outreach are paused until both your organization domain DNS and sender email/SMTP pass verification."
    : !issue.domainVerified
      ? "All workspace actions and email outreach are paused because your organization's DNS TXT record could not be verified."
      : "All workspace actions and email outreach are paused because your organization's sender email or SMTP credentials failed verification.";

  return (
    <View
      style={[styles.overlayRoot, { backgroundColor: colors.background }]}
      pointerEvents="auto"
    >
      <SafeAreaView style={styles.safeArea}>
        <ScrollView
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          <View
            style={[
              styles.card,
              {
                backgroundColor: colors.surface,
                borderColor: colors.errorBorder,
              },
            ]}
          >
            {/* Alert Icon Badge */}
            <View
              style={[
                styles.iconCircle,
                {
                  backgroundColor: colors.errorSoft,
                  borderColor: colors.errorBorder,
                },
              ]}
            >
              <ShieldAlert size={30} color={colors.error} strokeWidth={2.2} />
            </View>

            <Text style={[styles.title, { color: colors.text }]}>
              {headerTitle}
            </Text>

            {issue.domain ? (
              <View
                style={[
                  styles.domainBadge,
                  {
                    backgroundColor: colors.primarySoft,
                    borderColor: colors.primaryBorder,
                  },
                ]}
              >
                <Text style={[styles.domainBadgeText, { color: colors.primary }]}>
                  {issue.domain}
                </Text>
              </View>
            ) : null}

            <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
              {headerSubtitle}
            </Text>

            {/* Status Checklist */}
            <View style={styles.checksContainer}>
              {/* 1. Domain DNS Row */}
              <View
                style={[
                  styles.checkRow,
                  {
                    backgroundColor: issue.domainVerified
                      ? colors.successSoft
                      : colors.errorSoft,
                    borderColor: issue.domainVerified
                      ? colors.successBorder
                      : colors.errorBorder,
                  },
                ]}
              >
                <View style={styles.checkHeader}>
                  <View style={styles.checkTitleRow}>
                    <Globe
                      size={18}
                      color={issue.domainVerified ? colors.success : colors.error}
                    />
                    <Text style={[styles.checkTitle, { color: colors.text }]}>
                      Domain DNS Ownership
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.statusPill,
                      {
                        backgroundColor: issue.domainVerified
                          ? colors.successSoft
                          : colors.errorSoft,
                        borderColor: issue.domainVerified
                          ? colors.successBorder
                          : colors.errorBorder,
                      },
                    ]}
                  >
                    {issue.domainVerified ? (
                      <CheckCircle2 size={13} color={colors.success} />
                    ) : (
                      <AlertTriangle size={13} color={colors.error} />
                    )}
                    <Text
                      style={[
                        styles.statusPillText,
                        {
                          color: issue.domainVerified
                            ? colors.success
                            : colors.error,
                        },
                      ]}
                    >
                      {issue.domainVerified ? "VERIFIED" : "NOT VERIFIED"}
                    </Text>
                  </View>
                </View>

                {!issue.domainVerified && issue.domainError ? (
                  <Text
                    style={[styles.errorDetailText, { color: colors.error }]}
                  >
                    {issue.domainError}
                  </Text>
                ) : null}
              </View>

              {/* 2. Email & SMTP Row */}
              <View
                style={[
                  styles.checkRow,
                  {
                    backgroundColor: issue.emailVerified
                      ? colors.successSoft
                      : colors.errorSoft,
                    borderColor: issue.emailVerified
                      ? colors.successBorder
                      : colors.errorBorder,
                  },
                ]}
              >
                <View style={styles.checkHeader}>
                  <View style={styles.checkTitleRow}>
                    <MailWarning
                      size={18}
                      color={issue.emailVerified ? colors.success : colors.error}
                    />
                    <Text style={[styles.checkTitle, { color: colors.text }]}>
                      Sender Email & SMTP
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.statusPill,
                      {
                        backgroundColor: issue.emailVerified
                          ? colors.successSoft
                          : colors.errorSoft,
                        borderColor: issue.emailVerified
                          ? colors.successBorder
                          : colors.errorBorder,
                      },
                    ]}
                  >
                    {issue.emailVerified ? (
                      <CheckCircle2 size={13} color={colors.success} />
                    ) : (
                      <AlertTriangle size={13} color={colors.error} />
                    )}
                    <Text
                      style={[
                        styles.statusPillText,
                        {
                          color: issue.emailVerified
                            ? colors.success
                            : colors.error,
                        },
                      ]}
                    >
                      {issue.emailVerified ? "VERIFIED" : "NOT VERIFIED"}
                    </Text>
                  </View>
                </View>

                {!issue.emailVerified && issue.emailError ? (
                  <Text
                    style={[styles.errorDetailText, { color: colors.error }]}
                  >
                    {issue.emailError}
                  </Text>
                ) : null}
              </View>
            </View>

            {/* Member guidance notice */}
            {!isFounder ? (
              <View
                style={[
                  styles.memberNoticeBox,
                  {
                    backgroundColor: colors.warningSoft,
                    borderColor: colors.warningBorder,
                  },
                ]}
              >
                <Text style={[styles.memberNoticeTitle, { color: colors.text }]}>
                  Action Required by Organization Founder
                </Text>
                <Text
                  style={[
                    styles.memberNoticeBody,
                    { color: colors.textSecondary },
                  ]}
                >
                  Please contact your organization founder to re-verify your
                  domain DNS and SMTP settings. This screen will unlock
                  automatically as soon as verification succeeds.
                </Text>
              </View>
            ) : null}

            {recheckFeedback ? (
              <Text
                style={[styles.recheckFeedback, { color: colors.textSecondary }]}
              >
                {recheckFeedback}
              </Text>
            ) : null}

            {/* Action Buttons */}
            <View style={styles.actionsColumn}>
              {isFounder && !issue.domainVerified ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={onFixDomain}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    {
                      backgroundColor: colors.primary,
                      borderColor: colors.primary,
                      opacity: pressed ? 0.88 : 1,
                    },
                  ]}
                >
                  <Wrench size={17} color={colors.onPrimary} />
                  <Text
                    style={[styles.primaryBtnText, { color: colors.onPrimary }]}
                  >
                    Fix Domain Verification
                  </Text>
                </Pressable>
              ) : null}

              {isFounder && issue.domainVerified && !issue.emailVerified ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={onFixEmail}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    {
                      backgroundColor: colors.primary,
                      borderColor: colors.primary,
                      opacity: pressed ? 0.88 : 1,
                    },
                  ]}
                >
                  <Wrench size={17} color={colors.onPrimary} />
                  <Text
                    style={[styles.primaryBtnText, { color: colors.onPrimary }]}
                  >
                    Fix Email & SMTP Verification
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                accessibilityRole="button"
                disabled={isRechecking}
                onPress={onRecheck}
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    backgroundColor: colors.surfaceElevated,
                    borderColor: colors.border,
                    opacity: isRechecking ? 0.65 : pressed ? 0.88 : 1,
                  },
                ]}
              >
                {isRechecking ? (
                  <ActivityIndicator size="small" color={colors.primary} />
                ) : (
                  <RefreshCw size={16} color={colors.text} />
                )}
                <Text style={[styles.secondaryBtnText, { color: colors.text }]}>
                  {isRechecking
                    ? "Checking Live DNS & SMTP..."
                    : isFounder
                      ? "Re-check Now"
                      : "Re-check Status"}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={onLogout}
                style={({ pressed }) => [
                  styles.logoutBtn,
                  {
                    borderColor: colors.borderSubtle,
                    opacity: pressed ? 0.78 : 1,
                  },
                ]}
              >
                <LogOut size={15} color={colors.textSecondary} />
                <Text
                  style={[styles.logoutBtnText, { color: colors.textSecondary }]}
                >
                  Log Out
                </Text>
              </Pressable>
            </View>
          </View>
        </ScrollView>
      </SafeAreaView>
    </View>
  );
}

const styles = StyleSheet.create({
  overlayRoot: {
    ...StyleSheet.absoluteFill,
    zIndex: 9999,
    elevation: 24,
  },
  safeArea: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    justifyContent: "center",
    paddingHorizontal: tokens.spacing.lg,
    paddingVertical: tokens.spacing.xl,
  },
  card: {
    width: "100%",
    maxWidth: 460,
    alignSelf: "center",
    borderRadius: tokens.radius.card,
    borderWidth: 1,
    padding: tokens.spacing.lg,
    alignItems: "center",
    ...tokens.shadow.lg,
  },
  iconCircle: {
    width: 64,
    height: 64,
    borderRadius: 999,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: tokens.spacing.md,
  },
  title: {
    fontFamily: "FrauncesBold",
    fontSize: tokens.fontSize.lg,
    textAlign: "center",
    marginBottom: tokens.spacing.sm,
  },
  domainBadge: {
    paddingHorizontal: tokens.spacing.md,
    paddingVertical: tokens.spacing.xs,
    borderRadius: tokens.radius.full,
    borderWidth: 1,
    marginBottom: tokens.spacing.sm,
  },
  domainBadgeText: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.xs,
    letterSpacing: 0.2,
  },
  subtitle: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.sm,
    lineHeight: 20,
    textAlign: "center",
    marginBottom: tokens.spacing.lg,
  },
  checksContainer: {
    width: "100%",
    gap: tokens.spacing.sm,
    marginBottom: tokens.spacing.md,
  },
  checkRow: {
    width: "100%",
    borderRadius: tokens.radius.lg,
    borderWidth: 1,
    padding: tokens.spacing.md,
    gap: tokens.spacing.sm,
  },
  checkHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.spacing.sm,
    flexWrap: "wrap",
  },
  checkTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm,
    flexShrink: 1,
  },
  checkTitle: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.sm,
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: tokens.spacing.sm,
    paddingVertical: 3,
    borderRadius: tokens.radius.full,
    borderWidth: 1,
  },
  statusPillText: {
    fontFamily: "DMSansBold",
    fontSize: 11,
    letterSpacing: 0.4,
  },
  errorDetailText: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs,
    lineHeight: 17,
  },
  memberNoticeBox: {
    width: "100%",
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    padding: tokens.spacing.md,
    marginBottom: tokens.spacing.md,
    gap: 4,
  },
  memberNoticeTitle: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.xs,
  },
  memberNoticeBody: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs,
    lineHeight: 17,
  },
  recheckFeedback: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    textAlign: "center",
    marginBottom: tokens.spacing.md,
  },
  actionsColumn: {
    width: "100%",
    gap: tokens.spacing.sm,
    marginTop: tokens.spacing.xs,
  },
  primaryBtn: {
    height: 44,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: tokens.spacing.sm,
    paddingHorizontal: tokens.spacing.md,
    ...tokens.shadow.sm,
  },
  primaryBtnText: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.sm,
  },
  secondaryBtn: {
    height: 44,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: tokens.spacing.sm,
    paddingHorizontal: tokens.spacing.md,
  },
  secondaryBtnText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.sm,
  },
  logoutBtn: {
    height: 40,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    marginTop: 2,
  },
  logoutBtnText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
  },
});
