import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { ArrowLeft, Target } from "lucide-react-native";

import { tokens } from "../../constants/theme";
import { useTheme } from "../../hooks/useTheme";
import { appName, targetIndustriesCopy } from "../../constants/constants";
import { formatDisplayName } from "../../services/profileService";
import type { TargetIndustriesHeaderProps } from "../../types/industries";

export default function TargetIndustriesHeader({
  userName,
  isEditMode = false,
  onBack,
}: TargetIndustriesHeaderProps) {
  const colors = useTheme();
  const displayName = formatDisplayName(userName);

  return (
    <View style={styles.container}>
      <View style={styles.brandRow}>
        <View style={styles.brand}>
          {isEditMode && onBack ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back to Home"
              onPress={onBack}
              hitSlop={8}
              style={({ pressed }) => [
                styles.backBtn,
                {
                  backgroundColor: colors.surface,
                  borderColor: colors.border,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
            >
              <ArrowLeft size={16} color={colors.text} strokeWidth={1.8} />
            </Pressable>
          ) : (
            <View
              style={[
                styles.logoWrap,
                {
                  backgroundColor: colors.surface,
                  borderColor: colors.border,
                },
              ]}
            >
              <Image
                source={colors.icon}
                style={styles.logo}
                resizeMode="contain"
              />
            </View>
          )}
          <Text style={[styles.brandName, { color: colors.text }]}>
            {isEditMode ? "Edit Target Industries" : appName}
          </Text>
        </View>
        {!isEditMode ? (
          <View
            style={[
              styles.stepBadge,
              {
                backgroundColor: colors.surfaceElevated,
                borderColor: colors.border,
              },
            ]}
          >
            <Target size={12} color={colors.textSecondary} strokeWidth={1.75} />
            <Text
              style={[styles.stepBadgeText, { color: colors.textSecondary }]}
            >
              Step 3 of 3
            </Text>
          </View>
        ) : null}
      </View>

      <View style={styles.titleBlock}>
        <Text style={[styles.title, { color: colors.text }]}>
          {targetIndustriesCopy.title}
        </Text>
        <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
          {displayName ? `${displayName}, ` : ""}
          {targetIndustriesCopy.subtitle}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginBottom: tokens.spacing.lg,
  },
  brandRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  brand: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm,
  },
  logoWrap: {
    width: 32,
    height: 32,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  backBtn: {
    width: 34,
    height: 34,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  logo: {
    width: 20,
    height: 20,
  },
  brandName: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.md,
    letterSpacing: -0.3,
  },
  stepBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.xs,
    paddingHorizontal: tokens.spacing.sm,
    paddingVertical: tokens.spacing.xs,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
  },
  stepBadgeText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
  },
  titleBlock: {
    marginTop: tokens.spacing.lg,
  },
  title: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.xl,
    lineHeight: 32,
    letterSpacing: -0.5,
  },
  subtitle: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.sm,
    lineHeight: 20,
    marginTop: tokens.spacing.xs,
  },
});
