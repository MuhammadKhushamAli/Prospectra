import { useEffect, useRef, useState } from "react";
import {
  Animated,
  Easing,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  MailCheck,
  ShieldAlert,
  X,
} from "lucide-react-native";

import { tokens } from "../../constants/theme";
import type { EmailQuotaStatus } from "../../types/prospecting";

interface EmailSendQuotaBannerProps {
  quota: EmailQuotaStatus | null;
  colors: any;
  compact?: boolean;
}

interface EmailQuotaNavPillProps {
  quota: EmailQuotaStatus | null;
  colors: any;
  onPress: () => void;
}

interface EmailQuotaDetailModalProps {
  visible: boolean;
  quota: EmailQuotaStatus | null;
  colors: any;
  onClose: () => void;
}

function formatReputationLabel(rawTier: string): string {
  const upper = (rawTier || "WARMING_UP").toUpperCase();
  if (upper === "WARMING_UP") return "Warming Up";
  if (upper === "HIGH") return "High";
  if (upper === "MEDIUM") return "Medium";
  if (upper === "LOW") return "Low";
  if (upper === "BAD") return "Paused";
  return upper;
}

export function formatQuotaResetLabel(resetsAtUtc?: string | null): string {
  const now = new Date();
  const parsed = resetsAtUtc ? new Date(resetsAtUtc) : null;
  const resetDate =
    parsed && !Number.isNaN(parsed.getTime())
      ? parsed
      : new Date(
          Date.UTC(
            now.getUTCFullYear(),
            now.getUTCMonth(),
            now.getUTCDate() + 1,
            0,
            0,
            0,
          ),
        );

  const diffMs = Math.max(0, resetDate.getTime() - now.getTime());
  const totalMinutes = Math.max(1, Math.round(diffMs / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  const countdown = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
  const localTime = resetDate.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  return `Resets in ${countdown} (${localTime})`;
}

function getQuotaTones(quota: EmailQuotaStatus, colors: any) {
  const { dailyLimit, remainingToday, thresholdMet } = quota;
  const lowQuota =
    !thresholdMet &&
    dailyLimit > 0 &&
    remainingToday <= Math.max(3, Math.ceil(dailyLimit * 0.2));

  return {
    lowQuota,
    pausedByReputation: dailyLimit <= 0,
    toneBg: thresholdMet
      ? colors.errorSoft
      : lowQuota
        ? colors.warningSoft
        : colors.primarySoft,
    toneBorder: thresholdMet
      ? colors.errorBorder
      : lowQuota
        ? colors.warningBorder
        : colors.primaryBorder,
    toneAccent: thresholdMet
      ? colors.error
      : lowQuota
        ? colors.warning
        : colors.primary,
  };
}

function formatShortSideLabel(rawTier: string, thresholdMet: boolean, dailyLimit: number): string {
  if (dailyLimit <= 0) return "Paused";
  if (thresholdMet) return "Limit";
  const upper = (rawTier || "WARMING_UP").toUpperCase();
  if (upper === "WARMING_UP") return "Warmup";
  if (upper === "HIGH") return "High";
  if (upper === "MEDIUM") return "Medium";
  if (upper === "LOW") return "Low";
  return upper;
}

/**
 * Always-visible floating right-edge side handle that draws out into a full
 * right-side quota & domain reputation panel when clicked.
 */
export function EmailQuotaSideDrawer({
  quota,
  colors,
}: {
  quota: EmailQuotaStatus | null;
  colors: any;
}) {
  const { width: screenWidth } = useWindowDimensions();
  const drawerWidth = Math.min(330, Math.round(screenWidth * 0.85));

  const [isOpen, setIsOpen] = useState(false);
  const slideAnim = useRef(new Animated.Value(drawerWidth)).current;
  const backdropAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (isOpen) {
      slideAnim.setValue(drawerWidth);
      backdropAnim.setValue(0);
      Animated.parallel([
        Animated.timing(slideAnim, {
          toValue: 0,
          duration: 240,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(backdropAnim, {
          toValue: 1,
          duration: 220,
          useNativeDriver: true,
        }),
      ]).start();
    }
  }, [backdropAnim, drawerWidth, isOpen, slideAnim]);

  const handleClose = () => {
    Animated.parallel([
      Animated.timing(slideAnim, {
        toValue: drawerWidth,
        duration: 200,
        easing: Easing.in(Easing.cubic),
        useNativeDriver: true,
      }),
      Animated.timing(backdropAnim, {
        toValue: 0,
        duration: 180,
        useNativeDriver: true,
      }),
    ]).start(() => {
      setIsOpen(false);
    });
  };

  if (!quota) return null;

  const {
    dailyLimit,
    sentToday,
    remainingToday,
    thresholdMet,
    domainReputation,
    spamRiskScore,
    totalEmailsSentCount,
  } = quota;
  const { pausedByReputation, toneBg, toneBorder, toneAccent } = getQuotaTones(
    quota,
    colors,
  );
  const countText = pausedByReputation
    ? "0/0"
    : `${remainingToday}/${dailyLimit}`;
  const shortLabel = formatShortSideLabel(
    domainReputation,
    thresholdMet,
    dailyLimit,
  );

  return (
    <>
      {/* Always-visible Side Edge Tab */}
      {!isOpen ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Open email quota and domain reputation side panel"
          onPress={() => setIsOpen(true)}
          hitSlop={6}
          style={({ pressed }) => [
            styles.sideEdgeHandle,
            {
              backgroundColor: colors.surface,
              borderColor: toneBorder,
              opacity: pressed ? 0.82 : 1,
            },
          ]}
        >
          <View style={styles.sideEdgeTopRow}>
            <ChevronLeft size={13} color={toneAccent} strokeWidth={2.3} />
            <View
              style={[
                styles.sideEdgeIconWrap,
                {
                  backgroundColor: toneBg,
                  borderColor: toneBorder,
                },
              ]}
            >
              {thresholdMet ? (
                <ShieldAlert size={13} color={toneAccent} strokeWidth={2.1} />
              ) : (
                <MailCheck size={13} color={toneAccent} strokeWidth={2.1} />
              )}
            </View>
          </View>
          <Text
            style={[styles.sideEdgeCount, { color: toneAccent }]}
            numberOfLines={1}
          >
            {countText}
          </Text>
          <Text
            style={[styles.sideEdgeSubLabel, { color: colors.textSecondary }]}
            numberOfLines={1}
          >
            {shortLabel}
          </Text>
        </Pressable>
      ) : null}

      {/* Drawn-out Right Side Panel */}
      <Modal
        visible={isOpen}
        transparent
        animationType="none"
        onRequestClose={handleClose}
      >
        <View style={styles.drawerRoot}>
          <Animated.View
            style={[
              styles.drawerBackdrop,
              {
                backgroundColor: colors.overlay,
                opacity: backdropAnim,
              },
            ]}
          >
            <Pressable style={StyleSheet.absoluteFill} onPress={handleClose} />
          </Animated.View>

          <Animated.View
            style={[
              styles.drawerPanel,
              {
                width: drawerWidth,
                backgroundColor: colors.surface,
                borderLeftColor: colors.border,
                transform: [{ translateX: slideAnim }],
              },
            ]}
          >
            <SafeAreaView style={styles.drawerSafe}>
              <View
                style={[
                  styles.drawerHeader,
                  { borderBottomColor: colors.border },
                ]}
              >
                <View style={styles.drawerHeaderText}>
                  <Text style={[styles.modalTitle, { color: colors.text }]}>
                    Email Quota & Reputation
                  </Text>
                  <Text
                    style={[
                      styles.subText,
                      { color: colors.textSecondary },
                    ]}
                  >
                    Live daily send allowance
                  </Text>
                </View>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Close quota side panel"
                  onPress={handleClose}
                  hitSlop={8}
                  style={({ pressed }) => [
                    styles.modalCloseBtn,
                    {
                      backgroundColor: colors.surfaceElevated,
                      borderColor: colors.border,
                      opacity: pressed ? 0.75 : 1,
                    },
                  ]}
                >
                  <ChevronRight
                    size={16}
                    color={colors.textSecondary}
                    strokeWidth={2.1}
                  />
                </Pressable>
              </View>

              <ScrollView
                contentContainerStyle={styles.drawerBody}
                showsVerticalScrollIndicator={false}
              >
                <EmailSendQuotaBanner quota={quota} colors={colors} />

                <View style={styles.metricsGrid}>
                  <View
                    style={[
                      styles.metricTile,
                      {
                        backgroundColor: colors.surfaceElevated,
                        borderColor: colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.metricTileLabel,
                        { color: colors.textSecondary },
                      ]}
                    >
                      Remaining Today
                    </Text>
                    <Text
                      style={[styles.metricTileValue, { color: toneAccent }]}
                    >
                      {remainingToday}
                    </Text>
                  </View>

                  <View
                    style={[
                      styles.metricTile,
                      {
                        backgroundColor: colors.surfaceElevated,
                        borderColor: colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.metricTileLabel,
                        { color: colors.textSecondary },
                      ]}
                    >
                      Daily Limit
                    </Text>
                    <Text
                      style={[styles.metricTileValue, { color: colors.text }]}
                    >
                      {dailyLimit} / day
                    </Text>
                  </View>

                  <View
                    style={[
                      styles.metricTile,
                      {
                        backgroundColor: colors.surfaceElevated,
                        borderColor: colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.metricTileLabel,
                        { color: colors.textSecondary },
                      ]}
                    >
                      Reputation Tier
                    </Text>
                    <Text
                      style={[styles.metricTileValue, { color: toneAccent }]}
                    >
                      {formatReputationLabel(domainReputation)}
                    </Text>
                  </View>

                  <View
                    style={[
                      styles.metricTile,
                      {
                        backgroundColor: colors.surfaceElevated,
                        borderColor: colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.metricTileLabel,
                        { color: colors.textSecondary },
                      ]}
                    >
                      Predicted Spam Risk
                    </Text>
                    <Text
                      style={[styles.metricTileValue, { color: toneAccent }]}
                    >
                      {Math.round(spamRiskScore)}%
                    </Text>
                  </View>

                  <View
                    style={[
                      styles.metricTile,
                      {
                        backgroundColor: colors.surfaceElevated,
                        borderColor: colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.metricTileLabel,
                        { color: colors.textSecondary },
                      ]}
                    >
                      Sent Today
                    </Text>
                    <Text
                      style={[styles.metricTileValue, { color: colors.text }]}
                    >
                      {sentToday}
                    </Text>
                  </View>

                  <View
                    style={[
                      styles.metricTile,
                      {
                        backgroundColor: colors.surfaceElevated,
                        borderColor: colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.metricTileLabel,
                        { color: colors.textSecondary },
                      ]}
                    >
                      Lifetime Sent
                    </Text>
                    <Text
                      style={[styles.metricTileValue, { color: colors.text }]}
                    >
                      {totalEmailsSentCount ?? 0}
                    </Text>
                  </View>
                </View>

                <View
                  style={[
                    styles.infoNoteCard,
                    {
                      backgroundColor: colors.surfaceElevated,
                      borderColor: colors.borderSubtle,
                    },
                  ]}
                >
                  <Text
                    style={[styles.modalHint, { color: colors.textSecondary }]}
                  >
                    Domain reputation and spam risk are checked automatically
                    once every 24 hours (via Google Postmaster & DNS
                    deliverability). Each contact recipient counts as 1 send
                    toward your daily quota. {formatQuotaResetLabel(quota.resetsAtUtc)}.
                  </Text>
                </View>
              </ScrollView>
            </SafeAreaView>
          </Animated.View>
        </View>
      </Modal>
    </>
  );
}

/**
 * Compact, clearly clickable pill for top nav bars & Home screen:
 * displays remaining sends + domain reputation (e.g. "25/25 · Warming Up")
 * and opens EmailQuotaDetailModal when tapped.
 */
export function EmailQuotaNavPill({
  quota,
  colors,
  onPress,
}: EmailQuotaNavPillProps) {
  if (!quota) return null;

  const { dailyLimit, remainingToday, thresholdMet, domainReputation } = quota;
  const { pausedByReputation, toneBg, toneBorder, toneAccent } = getQuotaTones(
    quota,
    colors,
  );
  const repLabel = formatReputationLabel(domainReputation);
  const labelText = pausedByReputation
    ? "Paused"
    : thresholdMet
      ? `0/${dailyLimit} · Limit`
      : `${remainingToday}/${dailyLimit} · ${repLabel}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="View daily email quota and domain reputation details"
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => [
        styles.navPill,
        {
          backgroundColor: toneBg,
          borderColor: toneBorder,
          opacity: pressed ? 0.78 : 1,
        },
      ]}
    >
      {thresholdMet ? (
        <ShieldAlert size={13} color={toneAccent} strokeWidth={2.1} />
      ) : (
        <MailCheck size={13} color={toneAccent} strokeWidth={2.1} />
      )}
      <Text
        style={[styles.navPillText, { color: toneAccent }]}
        numberOfLines={1}
      >
        {labelText}
      </Text>
      <ChevronDown size={12} color={toneAccent} strokeWidth={2.2} />
    </Pressable>
  );
}

/**
 * Clean modal breakdown opened when tapping EmailQuotaNavPill.
 */
export function EmailQuotaDetailModal({
  visible,
  quota,
  colors,
  onClose,
}: EmailQuotaDetailModalProps) {
  if (!quota) return null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View style={[styles.modalOverlay, { backgroundColor: colors.overlay }]}>
        <Pressable style={styles.modalBackdrop} onPress={onClose} />
        <View
          style={[
            styles.modalCard,
            {
              backgroundColor: colors.surface,
              borderColor: colors.border,
            },
          ]}
        >
          <View style={styles.modalHeader}>
            <Text style={[styles.modalTitle, { color: colors.text }]}>
              Daily Email Quota & Reputation
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close quota details"
              onPress={onClose}
              hitSlop={8}
              style={({ pressed }) => [
                styles.modalCloseBtn,
                {
                  backgroundColor: colors.surfaceElevated,
                  borderColor: colors.border,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
            >
              <X size={15} color={colors.textSecondary} strokeWidth={2} />
            </Pressable>
          </View>

          <EmailSendQuotaBanner quota={quota} colors={colors} />

          <Text style={[styles.modalHint, { color: colors.textSecondary }]}>
            Your daily send limit automatically adjusts once every 24 hours
            based on your domain reputation and predicted spam risk.
          </Text>
        </View>
      </View>
    </Modal>
  );
}

export function EmailSendQuotaBanner({
  quota,
  colors,
  compact = false,
}: EmailSendQuotaBannerProps) {
  if (!quota) return null;

  const {
    dailyLimit,
    sentToday,
    remainingToday,
    thresholdMet,
    domainReputation,
    spamRiskScore,
  } = quota;

  const { lowQuota, pausedByReputation, toneBg, toneBorder, toneAccent } =
    getQuotaTones(quota, colors);

  const cardBg = thresholdMet
    ? colors.errorSoft
    : lowQuota
      ? colors.warningSoft
      : colors.surfaceElevated;

  const progressRatio =
    dailyLimit > 0 ? Math.min(1, Math.max(0, sentToday / dailyLimit)) : 1;

  const mainLabel = pausedByReputation
    ? "Sending Paused — High Spam Risk"
    : thresholdMet
      ? `Daily Send Limit Reached (${sentToday}/${dailyLimit})`
      : `${remainingToday} / ${dailyLimit} Emails Remaining Today`;

  const repLabel = formatReputationLabel(domainReputation);
  const roundedRisk = Math.round(spamRiskScore);

  if (compact) {
    return (
      <View
        style={[
          styles.compactContainer,
          {
            backgroundColor: toneBg,
            borderColor: toneBorder,
          },
        ]}
      >
        {thresholdMet ? (
          <AlertTriangle size={13} color={toneAccent} strokeWidth={2} />
        ) : (
          <MailCheck size={13} color={toneAccent} strokeWidth={2} />
        )}
        <Text
          style={[
            styles.compactText,
            { color: thresholdMet ? colors.error : colors.text },
          ]}
          numberOfLines={1}
        >
          {mainLabel} · {roundedRisk}% Spam Risk
        </Text>
      </View>
    );
  }

  return (
    <View
      style={[
        styles.bannerCard,
        {
          backgroundColor: cardBg,
          borderColor: toneBorder,
        },
      ]}
    >
      <View style={styles.topRow}>
        <View style={styles.leftRow}>
          <View
            style={[
              styles.iconBox,
              {
                backgroundColor: toneBg,
                borderColor: toneBorder,
              },
            ]}
          >
            {thresholdMet ? (
              <ShieldAlert size={14} color={toneAccent} strokeWidth={2} />
            ) : (
              <CheckCircle2 size={14} color={toneAccent} strokeWidth={2} />
            )}
          </View>
          <View style={styles.textBlock}>
            <Text
              style={[
                styles.mainTitle,
                { color: thresholdMet ? colors.error : colors.text },
              ]}
            >
              {mainLabel}
            </Text>
            <Text
              style={[styles.subText, { color: colors.textSecondary }]}
            >
              Sent today: {sentToday} · {formatQuotaResetLabel(quota.resetsAtUtc)}
            </Text>
          </View>
        </View>

        <View
          style={[
            styles.reputationPill,
            {
              backgroundColor: colors.surface,
              borderColor: toneBorder,
            },
          ]}
        >
          <Text
            style={[styles.reputationPillText, { color: toneAccent }]}
            numberOfLines={1}
          >
            {repLabel} · {roundedRisk}% Risk
          </Text>
        </View>
      </View>

      <View
        style={[
          styles.progressTrack,
          {
            backgroundColor: colors.surface,
            borderColor: colors.borderSubtle,
          },
        ]}
      >
        <View
          style={[
            styles.progressFill,
            {
              width: `${Math.round(progressRatio * 100)}%`,
              backgroundColor: toneAccent,
            },
          ]}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  sideEdgeHandle: {
    position: "absolute",
    right: 0,
    top: "42%",
    zIndex: 50,
    borderTopLeftRadius: tokens.radius.lg,
    borderBottomLeftRadius: tokens.radius.lg,
    borderWidth: 1,
    borderRightWidth: 0,
    paddingLeft: 7,
    paddingRight: 8,
    paddingVertical: 9,
    alignItems: "center",
    gap: 3,
    ...tokens.shadow.md,
  },
  sideEdgeTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
  },
  sideEdgeIconWrap: {
    width: 24,
    height: 24,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  sideEdgeCount: {
    fontFamily: "DMSansBold",
    fontSize: 12,
    lineHeight: 15,
  },
  sideEdgeSubLabel: {
    fontFamily: "DMSansMedium",
    fontSize: 10,
    lineHeight: 12,
  },
  drawerRoot: {
    flex: 1,
    flexDirection: "row",
    justifyContent: "flex-end",
  },
  drawerBackdrop: {
    ...StyleSheet.absoluteFill,
  },
  drawerPanel: {
    height: "100%",
    borderLeftWidth: 1,
    ...tokens.shadow.lg,
  },
  drawerSafe: {
    flex: 1,
  },
  drawerHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: tokens.spacing.lg,
    paddingVertical: tokens.spacing.md,
    borderBottomWidth: 1,
    gap: tokens.spacing.sm,
  },
  drawerHeaderText: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  drawerBody: {
    padding: tokens.spacing.lg,
    gap: tokens.spacing.md,
  },
  metricsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: tokens.spacing.sm,
  },
  metricTile: {
    width: "48%",
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    padding: tokens.spacing.md,
    gap: 4,
  },
  metricTileLabel: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs - 1,
  },
  metricTileValue: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.sm,
  },
  infoNoteCard: {
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    padding: tokens.spacing.md,
  },
  navPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: tokens.radius.full,
    borderWidth: 1,
    ...tokens.shadow.sm,
  },
  navPillText: {
    fontFamily: "DMSansSemiBold",
    fontSize: 12,
    lineHeight: 15,
  },
  modalOverlay: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: tokens.spacing.lg,
  },
  modalBackdrop: {
    ...StyleSheet.absoluteFill,
  },
  modalCard: {
    width: "100%",
    maxWidth: 420,
    borderRadius: tokens.radius.xl,
    borderWidth: 1,
    padding: tokens.spacing.lg,
    gap: tokens.spacing.md,
    ...tokens.shadow.lg,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.spacing.sm,
  },
  modalTitle: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.md,
    lineHeight: 22,
    flexShrink: 1,
  },
  modalCloseBtn: {
    width: 30,
    height: 30,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  modalHint: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs,
    lineHeight: 17,
  },
  compactContainer: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "center",
    gap: 6,
    paddingHorizontal: tokens.spacing.md,
    paddingVertical: 6,
    borderRadius: tokens.radius.full,
    borderWidth: 1,
    marginTop: tokens.spacing.xs,
    maxWidth: "92%",
  },
  compactText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
  },
  bannerCard: {
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    paddingHorizontal: tokens.spacing.md,
    paddingVertical: 10,
    gap: 8,
  },
  topRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.spacing.sm,
    flexWrap: "wrap",
  },
  leftRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm,
    flex: 1,
    minWidth: 180,
  },
  iconBox: {
    width: 28,
    height: 28,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  textBlock: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  mainTitle: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.xs,
    lineHeight: 18,
  },
  subText: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs - 1,
    lineHeight: 16,
  },
  reputationPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: tokens.radius.full,
    borderWidth: 1,
    flexShrink: 0,
  },
  reputationPillText: {
    fontFamily: "DMSansSemiBold",
    fontSize: 11,
  },
  progressTrack: {
    height: 5,
    borderRadius: 999,
    borderWidth: 1,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: 999,
  },
});
