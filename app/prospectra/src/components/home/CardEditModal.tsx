import {
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { ChevronRight, FolderKanban, Target, X } from "lucide-react-native";

import { tokens } from "../../constants/theme";
import { useTheme } from "../../hooks/useTheme";

export interface CardEditModalProps {
  visible: boolean;
  onClose: () => void;
  onEditTargetIndustries: () => void;
  onEditProjects: () => void;
}

export function CardEditModal({
  visible,
  onClose,
  onEditTargetIndustries,
  onEditProjects,
}: CardEditModalProps) {
  const colors = useTheme();

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <View style={[styles.overlay, { backgroundColor: colors.overlay }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close edit options backdrop"
          style={styles.backdrop}
          onPress={onClose}
        />

        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
            },
          ]}
        >
          <View
            style={[
              styles.header,
              {
                backgroundColor: colors.surface,
                borderBottomColor: colors.border,
              },
            ]}
          >
            <View style={styles.headerTextWrap}>
              <Text style={[styles.title, { color: colors.text }]}>
                Edit Prospecting Setup
              </Text>
              <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
                Choose what you want to update
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close"
              onPress={onClose}
              hitSlop={8}
              style={({ pressed }) => [
                styles.closeBtn,
                {
                  backgroundColor: colors.surfaceElevated,
                  borderColor: colors.border,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
            >
              <X size={16} color={colors.textSecondary} strokeWidth={1.85} />
            </Pressable>
          </View>

          <View style={styles.optionsList}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Edit target industries"
              onPress={onEditTargetIndustries}
              style={({ pressed }) => [
                styles.optionRow,
                {
                  backgroundColor: colors.surface,
                  borderColor: colors.border,
                  opacity: pressed ? 0.85 : 1,
                },
              ]}
            >
              <View
                style={[
                  styles.optionIconWrap,
                  {
                    backgroundColor: colors.primarySoft,
                    borderColor: colors.primaryBorder,
                  },
                ]}
              >
                <Target size={18} color={colors.primary} strokeWidth={1.85} />
              </View>
              <View style={styles.optionTextWrap}>
                <Text style={[styles.optionTitle, { color: colors.text }]}>
                  Target Industries
                </Text>
                <Text
                  style={[styles.optionDesc, { color: colors.textSecondary }]}
                >
                  Select or customize the industries Prospectra targets
                </Text>
              </View>
              <ChevronRight
                size={18}
                color={colors.textSecondary}
                strokeWidth={1.85}
              />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Edit projects"
              onPress={onEditProjects}
              style={({ pressed }) => [
                styles.optionRow,
                {
                  backgroundColor: colors.surface,
                  borderColor: colors.border,
                  opacity: pressed ? 0.85 : 1,
                },
              ]}
            >
              <View
                style={[
                  styles.optionIconWrap,
                  {
                    backgroundColor: colors.primarySoft,
                    borderColor: colors.primaryBorder,
                  },
                ]}
              >
                <FolderKanban
                  size={18}
                  color={colors.primary}
                  strokeWidth={1.85}
                />
              </View>
              <View style={styles.optionTextWrap}>
                <Text style={[styles.optionTitle, { color: colors.text }]}>
                  Projects
                </Text>
                <Text
                  style={[styles.optionDesc, { color: colors.textSecondary }]}
                >
                  Add, update, remove, or re-sync your showcase projects
                </Text>
              </View>
              <ChevronRight
                size={18}
                color={colors.textSecondary}
                strokeWidth={1.85}
              />
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: tokens.spacing.md,
  },
  backdrop: {
    ...StyleSheet.absoluteFill,
  },
  sheet: {
    width: "100%",
    maxWidth: 420,
    borderRadius: tokens.radius.xl,
    borderWidth: 1,
    overflow: "hidden",
    ...tokens.shadow.lg,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.spacing.sm,
    paddingHorizontal: tokens.spacing.md,
    paddingVertical: tokens.spacing.sm + 4,
    borderBottomWidth: 1,
  },
  headerTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.md,
    lineHeight: 22,
  },
  subtitle: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
    marginTop: 2,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: tokens.radius.sm,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  optionsList: {
    padding: tokens.spacing.md,
    gap: tokens.spacing.sm + 2,
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm + 4,
    paddingHorizontal: tokens.spacing.md,
    paddingVertical: tokens.spacing.sm + 6,
    borderRadius: tokens.radius.lg,
    borderWidth: 1,
    ...tokens.shadow.sm,
  },
  optionIconWrap: {
    width: 40,
    height: 40,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  optionTextWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  optionTitle: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.sm,
    lineHeight: 20,
  },
  optionDesc: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
  },
});
