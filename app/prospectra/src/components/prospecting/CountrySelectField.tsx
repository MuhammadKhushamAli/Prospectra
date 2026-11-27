import { useMemo, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { Check, ChevronDown, Globe, RefreshCw, Search, X } from "lucide-react-native";

import { tokens } from "../../constants/theme";
import { useTheme } from "../../hooks/useTheme";
import type { CountryOption } from "../../services/countriesService";

export interface CountrySelectFieldProps {
  countries: CountryOption[];
  selectedCountry: string | null;
  isLoadingCountries: boolean;
  isSaving: boolean;
  countriesError?: string | null;
  disabled?: boolean;
  onSelectCountry: (country: CountryOption) => void;
  onRetryFetchCountries?: () => void;
}

export function CountrySelectField({
  countries,
  selectedCountry,
  isLoadingCountries,
  isSaving,
  countriesError,
  disabled = false,
  onSelectCountry,
  onRetryFetchCountries,
}: CountrySelectFieldProps) {
  const colors = useTheme();
  const [modalVisible, setModalVisible] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const selectedOption = useMemo(() => {
    if (!selectedCountry) return null;
    const target = selectedCountry.trim().toLowerCase();
    return countries.find((c) => c.name.toLowerCase() === target) ?? null;
  }, [countries, selectedCountry]);

  const filteredCountries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return countries;

    const startsWithMatches: CountryOption[] = [];
    const containsMatches: CountryOption[] = [];

    for (const c of countries) {
      const nameLower = c.name.toLowerCase();
      const codeLower = c.code.toLowerCase();
      if (nameLower.startsWith(q) || codeLower === q) {
        startsWithMatches.push(c);
      } else if (nameLower.includes(q) || codeLower.includes(q)) {
        containsMatches.push(c);
      }
    }

    return [...startsWithMatches, ...containsMatches];
  }, [countries, searchQuery]);

  const handleOpen = () => {
    if (disabled || isSaving) return;
    setSearchQuery("");
    setModalVisible(true);
  };

  const handleClose = () => {
    setModalVisible(false);
  };

  const handlePickCountry = (country: CountryOption) => {
    setModalVisible(false);
    setSearchQuery("");
    onSelectCountry(country);
  };

  const isBusy = isSaving || (isLoadingCountries && countries.length === 0);

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Select target country for company search"
        disabled={disabled || isSaving}
        onPress={handleOpen}
        style={({ pressed }) => [
          styles.trigger,
          {
            backgroundColor: colors.surface,
            borderColor: selectedCountry ? colors.primaryBorder : colors.border,
            opacity: disabled ? 0.6 : pressed ? 0.85 : 1,
          },
        ]}
      >
        <View
          style={[
            styles.iconWrap,
            {
              backgroundColor: colors.primarySoft,
              borderColor: colors.primaryBorder,
            },
          ]}
        >
          <Globe size={15} color={colors.primary} strokeWidth={1.85} />
        </View>

        <View style={styles.textWrap}>
          <Text style={[styles.caption, { color: colors.textSecondary }]}>
            TARGET COUNTRY
          </Text>
          <View style={styles.valueRow}>
            {selectedOption?.flag ? (
              <Text style={styles.flagSmall}>{selectedOption.flag}</Text>
            ) : null}
            <Text
              numberOfLines={1}
              style={[
                styles.valueText,
                {
                  color: selectedCountry ? colors.text : colors.placeholder,
                  fontFamily: selectedCountry ? "DMSansSemiBold" : "DMSansMedium",
                },
              ]}
            >
              {isSaving
                ? "Saving country..."
                : selectedCountry || "Select country to search companies"}
            </Text>
          </View>
        </View>

        <View style={styles.trailingWrap}>
          {isBusy ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : (
            <ChevronDown
              size={16}
              color={colors.textSecondary}
              strokeWidth={1.85}
            />
          )}
        </View>
      </Pressable>

      <Modal
        visible={modalVisible}
        transparent
        animationType="fade"
        onRequestClose={handleClose}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === "ios" ? "padding" : undefined}
          style={[styles.modalOverlay, { backgroundColor: colors.overlay }]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close country picker backdrop"
            style={styles.backdropPress}
            onPress={handleClose}
          />

          <View
            style={[
              styles.modalSheet,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
              },
            ]}
          >
            {/* Header */}
            <View
              style={[
                styles.modalHeader,
                {
                  borderBottomColor: colors.border,
                  backgroundColor: colors.surface,
                },
              ]}
            >
              <View style={styles.modalHeaderTextWrap}>
                <Text style={[styles.modalTitle, { color: colors.text }]}>
                  Select Target Country
                </Text>
                <Text
                  style={[styles.modalSubtitle, { color: colors.textSecondary }]}
                >
                  Only companies from this country will be searched
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close country selector"
                onPress={handleClose}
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

            {/* Search bar */}
            <View style={styles.searchContainer}>
              <View
                style={[
                  styles.searchInputRow,
                  {
                    backgroundColor: colors.surface,
                    borderColor: colors.border,
                  },
                ]}
              >
                <Search
                  size={15}
                  color={colors.textSecondary}
                  strokeWidth={1.85}
                />
                <TextInput
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  placeholder="Search country name or code..."
                  placeholderTextColor={colors.placeholder}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[styles.searchInput, { color: colors.text }]}
                />
                {searchQuery.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Clear country search"
                    onPress={() => setSearchQuery("")}
                    hitSlop={8}
                  >
                    <X size={14} color={colors.textSecondary} strokeWidth={1.85} />
                  </Pressable>
                ) : null}
              </View>
            </View>

            {/* Country list */}
            {isLoadingCountries && countries.length === 0 ? (
              <View style={styles.stateCenter}>
                <ActivityIndicator size="small" color={colors.primary} />
                <Text
                  style={[styles.stateText, { color: colors.textSecondary }]}
                >
                  Loading countries...
                </Text>
              </View>
            ) : countries.length === 0 ? (
              <View style={styles.stateCenter}>
                <Text style={[styles.stateText, { color: colors.error }]}>
                  {countriesError || "Unable to load countries right now."}
                </Text>
                {onRetryFetchCountries ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Retry loading countries"
                    onPress={onRetryFetchCountries}
                    style={({ pressed }) => [
                      styles.retryBtn,
                      {
                        backgroundColor: colors.primary,
                        opacity: pressed ? 0.85 : 1,
                      },
                    ]}
                  >
                    <RefreshCw
                      size={14}
                      color={colors.onPrimary}
                      strokeWidth={1.85}
                    />
                    <Text
                      style={[styles.retryBtnText, { color: colors.onPrimary }]}
                    >
                      Retry
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <FlatList
                data={filteredCountries}
                keyExtractor={(item) => `${item.code || item.name}-${item.name}`}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={styles.listContent}
                ListEmptyComponent={
                  <View style={styles.stateCenter}>
                    <Text
                      style={[styles.stateText, { color: colors.textSecondary }]}
                    >
                      No countries match "{searchQuery.trim()}".
                    </Text>
                  </View>
                }
                renderItem={({ item }) => {
                  const isSelected =
                    Boolean(selectedCountry) &&
                    item.name.toLowerCase() ===
                      selectedCountry!.trim().toLowerCase();

                  return (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ selected: isSelected }}
                      onPress={() => handlePickCountry(item)}
                      style={({ pressed }) => [
                        styles.countryRow,
                        {
                          backgroundColor: isSelected
                            ? colors.primarySoft
                            : pressed
                              ? colors.surfaceElevated
                              : "transparent",
                          borderColor: isSelected
                            ? colors.primaryBorder
                            : "transparent",
                        },
                      ]}
                    >
                      <Text style={styles.flagRow}>{item.flag || "🌐"}</Text>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.countryName,
                          {
                            color: isSelected ? colors.primary : colors.text,
                            fontFamily: isSelected
                              ? "DMSansSemiBold"
                              : "DMSansMedium",
                          },
                        ]}
                      >
                        {item.name}
                      </Text>
                      {item.code ? (
                        <View
                          style={[
                            styles.codeBadge,
                            {
                              backgroundColor: colors.surface,
                              borderColor: colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.codeBadgeText,
                              { color: colors.textSecondary },
                            ]}
                          >
                            {item.code}
                          </Text>
                        </View>
                      ) : null}
                      {isSelected ? (
                        <Check
                          size={16}
                          color={colors.primary}
                          strokeWidth={2.25}
                        />
                      ) : null}
                    </Pressable>
                  );
                }}
              />
            )}
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  trigger: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm + 2,
    paddingHorizontal: tokens.spacing.sm + 4,
    paddingVertical: tokens.spacing.sm + 2,
    borderRadius: tokens.radius.lg,
    borderWidth: 1,
  },
  iconWrap: {
    width: 32,
    height: 32,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  textWrap: {
    flex: 1,
    minWidth: 0,
  },
  caption: {
    fontFamily: "DMSansMedium",
    fontSize: 10,
    lineHeight: 13,
    letterSpacing: 0.6,
  },
  valueRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 1,
  },
  flagSmall: {
    fontSize: 14,
    lineHeight: 18,
  },
  valueText: {
    flex: 1,
    fontSize: tokens.fontSize.sm,
    lineHeight: 19,
  },
  trailingWrap: {
    width: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  modalOverlay: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: tokens.spacing.md,
    paddingVertical: tokens.spacing.lg,
  },
  backdropPress: {
    ...StyleSheet.absoluteFill,
  },
  modalSheet: {
    width: "100%",
    maxWidth: 520,
    maxHeight: "80%",
    borderRadius: tokens.radius.xl,
    borderWidth: 1,
    overflow: "hidden",
    ...tokens.shadow.lg,
  },
  modalHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: tokens.spacing.sm,
    paddingHorizontal: tokens.spacing.md,
    paddingVertical: tokens.spacing.sm + 4,
    borderBottomWidth: 1,
  },
  modalHeaderTextWrap: {
    flex: 1,
    minWidth: 0,
  },
  modalTitle: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.md,
    lineHeight: 22,
  },
  modalSubtitle: {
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
  searchContainer: {
    paddingHorizontal: tokens.spacing.md,
    paddingTop: tokens.spacing.sm + 4,
    paddingBottom: tokens.spacing.sm,
  },
  searchInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm,
    paddingHorizontal: tokens.spacing.sm + 4,
    paddingVertical: Platform.OS === "ios" ? 10 : 6,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
  },
  searchInput: {
    flex: 1,
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.sm,
    paddingVertical: 0,
  },
  listContent: {
    paddingHorizontal: tokens.spacing.sm + 4,
    paddingBottom: tokens.spacing.md,
  },
  countryRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm + 2,
    paddingHorizontal: tokens.spacing.sm + 4,
    paddingVertical: tokens.spacing.sm + 2,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    marginBottom: 2,
  },
  flagRow: {
    fontSize: 18,
    lineHeight: 22,
    width: 24,
    textAlign: "center",
  },
  countryName: {
    flex: 1,
    fontSize: tokens.fontSize.sm,
    lineHeight: 20,
  },
  codeBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 1,
  },
  codeBadgeText: {
    fontFamily: "DMSansMedium",
    fontSize: 10,
    lineHeight: 14,
    letterSpacing: 0.4,
  },
  stateCenter: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: tokens.spacing.xl,
    paddingHorizontal: tokens.spacing.md,
    gap: tokens.spacing.sm,
  },
  stateText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.sm,
    textAlign: "center",
  },
  retryBtn: {
    marginTop: tokens.spacing.xs,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: tokens.spacing.md,
    paddingVertical: tokens.spacing.sm,
    borderRadius: tokens.radius.md,
  },
  retryBtnText: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.xs,
  },
});
