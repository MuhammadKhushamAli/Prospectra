import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { router, useFocusEffect } from "expo-router";
import { LogOut, Sparkles } from "lucide-react-native";
import { Gesture } from "react-native-gesture-handler";
import Animated, {
  cancelAnimation,
  Easing,
  Extrapolation,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

import { tokens } from "../../constants/theme";
import { useTheme } from "../../hooks/useTheme";
import { getSupabaseClient } from "../../config/supabaseClient";
import { TABLES } from "../../constants/tables";
import { checkUserOnboardingStatus } from "../../services/onboardingService";
import { fetchUserEmailQuota } from "../../services/emailQuotaService";
import { formatDisplayName, isProfileComplete } from "../../services/profileService";
import { fetchUserIdCardProfile } from "../../helpers/home/homeCardHelpers";
import type { EmailQuotaStatus } from "../../types/prospecting";
import type { UserIdCardProfile } from "../../types/profile";
import type { UserOnboardingStatus } from "../../types/onboarding";
import PLoader from "../ui/PLoader";
import {
  EmailQuotaDetailModal,
  EmailQuotaNavPill,
} from "../prospecting/EmailSendQuotaBanner";
import { UserIdCard } from "./UserIdCard";
import { TeamManagementButton } from "./TeamManagementButton";
import { CardEditModal } from "./CardEditModal";

export default function HomeScreen() {
  const colors = useTheme();
  const { width: screenWidth } = useWindowDimensions();

  const [profile, setProfile] = useState<UserIdCardProfile | null>(null);
  const [onboardingStatus, setOnboardingStatus] =
    useState<UserOnboardingStatus | null>(null);
  const [isFounder, setIsFounder] = useState(false);
  const [emailQuota, setEmailQuota] = useState<EmailQuotaStatus | null>(null);
  const [showQuotaModal, setShowQuotaModal] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isNavigating, setIsNavigating] = useState(false);
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isLogoutModalOpen, setIsLogoutModalOpen] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  // Track whether profile was previously incomplete so returning from profile-setup flips 3D
  const wasIncompleteRef = useRef<boolean | null>(null);
  const isNavigatingRef = useRef(false);

  // Reanimated shared values (UI thread)
  const translateX = useSharedValue(0);
  const idleSwipeX = useSharedValue(0);
  const cardOpacity = useSharedValue(1);
  // 0deg = Front face visible, 180deg = Back face visible
  const flipRotation = useSharedValue(0);

  const startIdleLeftSwipeAnimation = useCallback(() => {
    idleSwipeX.value = 0;
    idleSwipeX.value = withRepeat(
      withSequence(
        withDelay(
          1100,
          withTiming(-22, {
            duration: 500,
            easing: Easing.out(Easing.cubic),
          }),
        ),
        withSpring(0, {
          damping: 12,
          stiffness: 150,
          mass: 0.8,
        }),
        withDelay(1400, withTiming(0, { duration: 100 })),
      ),
      -1,
      false,
    );
  }, [idleSwipeX]);

  useEffect(() => {
    if (
      !isLoading &&
      !isNavigating &&
      !isEditModalOpen &&
      !isLogoutModalOpen &&
      !isLoggingOut
    ) {
      startIdleLeftSwipeAnimation();
    } else {
      cancelAnimation(idleSwipeX);
    }
    return () => {
      cancelAnimation(idleSwipeX);
    };
  }, [
    isLoading,
    isNavigating,
    isEditModalOpen,
    isLogoutModalOpen,
    isLoggingOut,
    idleSwipeX,
    startIdleLeftSwipeAnimation,
  ]);

  const complete =
    isProfileComplete(profile) &&
    onboardingStatus?.hasProfile !== false &&
    onboardingStatus?.hasProjects !== false &&
    onboardingStatus?.hasTargetIndustries !== false;

  const handleStartProspecting = useCallback(async () => {
    if (isNavigatingRef.current) return;
    isNavigatingRef.current = true;
    setIsNavigating(true);

    try {
      const status = await checkUserOnboardingStatus();
      if (status.targetRoute !== "/home") {
        router.push(status.targetRoute as any);
        return;
      }
      router.push("/prospecting" as any);
    } catch {
      router.push("/profile-setup");
    }
  }, []);

  const navigateFromCard = useCallback(() => {
    void handleStartProspecting();
  }, [handleStartProspecting]);

  const snapCardBackToCenter = useCallback(() => {
    translateX.value = withSpring(0, {
      damping: 18,
      stiffness: 180,
      mass: 0.9,
    });
    cardOpacity.value = withSpring(1);
  }, [cardOpacity, translateX]);

  const promptLogoutFromSwipe = useCallback(() => {
    setIsLogoutModalOpen(true);
  }, []);

  const handleCancelLogout = useCallback(() => {
    if (isLoggingOut) return;
    setIsLogoutModalOpen(false);
    snapCardBackToCenter();
  }, [isLoggingOut, snapCardBackToCenter]);

  const handleConfirmLogout = useCallback(async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      await getSupabaseClient().auth.signOut();
    } catch {
      // Proceed to /auth even if remote sign-out fails
    } finally {
      setIsLogoutModalOpen(false);
      setIsLoggingOut(false);
      router.replace("/auth");
    }
  }, [isLoggingOut]);

  useFocusEffect(
    useCallback(() => {
      let isMounted = true;
      let realtimeChannel: ReturnType<ReturnType<typeof getSupabaseClient>["channel"]> | null = null;
      const supabase = getSupabaseClient();

      // Immediately reset navigation state, swipe position, opacity & restart subtle left-swipe hint when returning to Home
      isNavigatingRef.current = false;
      setIsNavigating(false);
      setIsEditModalOpen(false);
      setIsLogoutModalOpen(false);
      setIsLoggingOut(false);
      translateX.value = 0;
      cardOpacity.value = 1;
      startIdleLeftSwipeAnimation();

      async function loadData(isBackgroundSync = false) {
        try {
          const onboarding = await checkUserOnboardingStatus();
          if (!isMounted) return;
          setOnboardingStatus(onboarding);
          if (onboarding.targetRoute !== "/home") {
            router.replace(onboarding.targetRoute as any);
            return;
          }

          const { data: sessionData } = await supabase.auth.getSession();
          const user = sessionData?.session?.user;
          if (!user) {
            router.replace("/auth");
            return;
          }

          const metaName =
            (user.user_metadata?.full_name as string) ||
            (user.user_metadata?.display_name as string) ||
            null;

          const fetchedProfile = await fetchUserIdCardProfile(
            user.id,
            metaName,
            user.email ?? null,
            onboarding,
          );

          if (!isMounted) return;

          const { data: memberData } = await supabase
            .from(TABLES.ORGANIZATION_MEMBERS)
            .select("role, org_id")
            .eq("user_id", user.id)
            .limit(1)
            .maybeSingle();

          setIsFounder(memberData?.role === "founder");
          if (memberData?.org_id) {
            void fetchUserEmailQuota(memberData.org_id, user.id).then((q) => {
              if (isMounted && q) setEmailQuota(q);
            });
          }

          if (!isBackgroundSync) {
            const nowComplete =
              isProfileComplete(fetchedProfile) &&
              onboarding.hasProfile !== false &&
              onboarding.hasProjects !== false &&
              onboarding.hasTargetIndustries !== false;

            if (wasIncompleteRef.current === null) {
              // Initial mount: start on front (0deg) if complete, or flipped on back (180deg) if incomplete
              flipRotation.value = nowComplete ? 0 : 180;
              wasIncompleteRef.current = !nowComplete;
            } else if (wasIncompleteRef.current && nowComplete) {
              // Returned from profile setup after completing profile: smooth 3D Y-axis flip (~400ms)
              flipRotation.value = 180;
              flipRotation.value = withTiming(0, {
                duration: 400,
                easing: Easing.inOut(Easing.cubic),
              });
              wasIncompleteRef.current = false;
            } else {
              flipRotation.value = nowComplete ? 0 : 180;
              wasIncompleteRef.current = !nowComplete;
            }
          }

          setProfile(fetchedProfile);

          // Subscribe to live Supabase Realtime for role (organization_members) & profile (user_profiles) updates
          if (!realtimeChannel && isMounted) {
            realtimeChannel = supabase
              .channel(`home_member_live_${user.id}_${Date.now()}`)
              .on(
                "postgres_changes",
                {
                  event: "*",
                  schema: "public",
                  table: TABLES.ORGANIZATION_MEMBERS,
                  filter: `user_id=eq.${user.id}`,
                },
                (payload: any) => {
                  if (!isMounted) return;
                  if (payload.eventType === "DELETE") {
                    setIsFounder(false);
                    return;
                  }
                  const nextRow: any = payload.new;
                  if (nextRow && typeof nextRow.role === "string") {
                    setIsFounder(nextRow.role === "founder");
                  }
                  if (nextRow?.org_id) {
                    void fetchUserEmailQuota(nextRow.org_id, user.id).then(
                      (q) => {
                        if (isMounted && q) setEmailQuota(q);
                      },
                    );
                  }
                },
              )
              .on(
                "postgres_changes",
                {
                  event: "UPDATE",
                  schema: "public",
                  table: TABLES.ORGANIZATIONS,
                },
                (payload: any) => {
                  if (!isMounted) return;
                  const orgRow: any = payload.new;
                  if (orgRow?.id) {
                    void fetchUserEmailQuota(orgRow.id, user.id).then((q) => {
                      if (isMounted && q) setEmailQuota(q);
                    });
                  }
                },
              )
              .on(
                "postgres_changes",
                {
                  event: "*",
                  schema: "public",
                  table: TABLES.USER_PROFILES,
                  filter: `user_id=eq.${user.id}`,
                },
                () => {
                  if (!isMounted) return;
                  void loadData(true);
                },
              )
              .subscribe();
          }
        } catch {
          if (isMounted && !isBackgroundSync) {
            router.replace("/auth");
          }
        } finally {
          if (isMounted && !isBackgroundSync) {
            setIsLoading(false);
          }
        }
      }

      void loadData(false);

      return () => {
        isMounted = false;
        if (realtimeChannel) {
          supabase.removeChannel(realtimeChannel);
          realtimeChannel = null;
        }
      };
    }, [cardOpacity, flipRotation, startIdleLeftSwipeAnimation, translateX]),
  );

  // Swipe threshold (~120px or ~35% of screen width)
  const swipeThreshold = Math.min(120, Math.round(screenWidth * 0.35));

  const panGesture = Gesture.Pan()
    .enabled(
      !isLoading &&
        !isNavigating &&
        !isEditModalOpen &&
        !isLogoutModalOpen &&
        !isLoggingOut,
    )
    .activeOffsetX([-10, 10])
    .onBegin(() => {
      "worklet";
      cancelAnimation(idleSwipeX);
      idleSwipeX.value = withTiming(0, { duration: 120 });
    })
    .onUpdate((event) => {
      "worklet";
      translateX.value = event.translationX;
      cardOpacity.value = interpolate(
        Math.abs(event.translationX),
        [0, swipeThreshold * 2.2],
        [1, 0.35],
        Extrapolation.CLAMP,
      );
    })
    .onEnd((event) => {
      "worklet";
      if (event.translationX <= -swipeThreshold) {
        // Swipe left -> proceed to prospecting / onboarding
        translateX.value = withTiming(-screenWidth * 1.15, {
          duration: 250,
          easing: Easing.out(Easing.cubic),
        });
        cardOpacity.value = withTiming(0, { duration: 250 }, (finished) => {
          if (finished) {
            scheduleOnRN(navigateFromCard);
          }
        });
      } else if (event.translationX >= swipeThreshold) {
        // Swipe right -> confirm logout (snap back cleanly if user cancels)
        translateX.value = withSpring(0, {
          damping: 18,
          stiffness: 180,
          mass: 0.9,
        });
        cardOpacity.value = withSpring(1);
        scheduleOnRN(promptLogoutFromSwipe);
      } else {
        translateX.value = withSpring(0, {
          damping: 18,
          stiffness: 180,
          mass: 0.9,
        });
        cardOpacity.value = withSpring(1);
        scheduleOnRN(startIdleLeftSwipeAnimation);
      }
    });

  const cardDragAnimatedStyle = useAnimatedStyle(() => {
    const combinedX = translateX.value + idleSwipeX.value;
    const rotateZ = interpolate(
      combinedX,
      [-screenWidth * 0.75, 0, screenWidth * 0.75],
      [-15, 0, 15],
      Extrapolation.CLAMP,
    );
    return {
      opacity: cardOpacity.value,
      transform: [
        { translateX: combinedX },
        { rotateZ: `${rotateZ}deg` },
      ],
    };
  });

  const frontFaceAnimatedStyle = useAnimatedStyle(() => {
    const rotateY = interpolate(
      flipRotation.value,
      [0, 180],
      [0, 180],
      Extrapolation.CLAMP,
    );
    const faceOpacity = interpolate(
      flipRotation.value,
      [0, 89, 90, 180],
      [1, 1, 0, 0],
      Extrapolation.CLAMP,
    );
    return {
      opacity: faceOpacity,
      transform: [{ perspective: 1200 }, { rotateY: `${rotateY}deg` }],
      backfaceVisibility: "hidden" as const,
    };
  });

  const backFaceAnimatedStyle = useAnimatedStyle(() => {
    const rotateY = interpolate(
      flipRotation.value,
      [0, 180],
      [-180, 0],
      Extrapolation.CLAMP,
    );
    const faceOpacity = interpolate(
      flipRotation.value,
      [0, 89, 90, 180],
      [0, 0, 1, 1],
      Extrapolation.CLAMP,
    );
    return {
      opacity: faceOpacity,
      transform: [{ perspective: 1200 }, { rotateY: `${rotateY}deg` }],
      backfaceVisibility: "hidden" as const,
    };
  });

  const hintAnimatedStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      Math.abs(translateX.value),
      [0, swipeThreshold * 0.55],
      [1, 0],
      Extrapolation.CLAMP,
    );
    return { opacity };
  });

  const logoutSwipeIndicatorStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      translateX.value,
      [0, 24, swipeThreshold],
      [0, 0.25, 1],
      Extrapolation.CLAMP,
    );
    return { opacity };
  });

  const prospectSwipeIndicatorStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      translateX.value,
      [-swipeThreshold, -24, 0],
      [1, 0.25, 0],
      Extrapolation.CLAMP,
    );
    return { opacity };
  });

  const displayName = formatDisplayName(profile?.name);
  const userInitial =
    displayName.charAt(0).toUpperCase() ||
    profile?.name?.trim()?.charAt(0)?.toUpperCase() ||
    "P";

  if (isLoading || isNavigating) {
    return (
      <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
        <PLoader isLoading={true} fullScreen />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: colors.background }]}>
      <View style={styles.screenContainer}>
        <UserIdCard
          profile={profile}
          displayName={displayName}
          userInitial={userInitial}
          complete={complete}
          panGesture={panGesture}
          cardDragAnimatedStyle={cardDragAnimatedStyle}
          frontFaceAnimatedStyle={frontFaceAnimatedStyle}
          backFaceAnimatedStyle={backFaceAnimatedStyle}
          onNavigate={navigateFromCard}
          onEdit={() => setIsEditModalOpen(true)}
          colors={colors}
        />

        {/* Swipe Hint & Directional Drag Feedback */}
        <View style={styles.hintSlot}>
          <Animated.View style={[styles.hintWrap, hintAnimatedStyle]}>
            <Text style={[styles.hintText, { color: colors.textSecondary }]}>
              {complete
                ? "‹‹‹ Swipe left to prospect  •  Swipe right to logout ›››"
                : "‹‹‹ Swipe left to setup  •  Swipe right to logout ›››"}
            </Text>
          </Animated.View>

          <Animated.View
            pointerEvents="none"
            style={[
              styles.dragPillOverlay,
              styles.dragPill,
              {
                backgroundColor: colors.errorSoft,
                borderColor: colors.errorBorder,
              },
              logoutSwipeIndicatorStyle,
            ]}
          >
            <LogOut size={14} color={colors.error} strokeWidth={1.85} />
            <Text style={[styles.dragPillText, { color: colors.error }]}>
              Release to log out
            </Text>
          </Animated.View>

          <Animated.View
            pointerEvents="none"
            style={[
              styles.dragPillOverlay,
              styles.dragPill,
              {
                backgroundColor: colors.primarySoft,
                borderColor: colors.primaryBorder,
              },
              prospectSwipeIndicatorStyle,
            ]}
          >
            <Sparkles size={14} color={colors.primary} strokeWidth={1.85} />
            <Text style={[styles.dragPillText, { color: colors.primary }]}>
              {complete ? "Release to prospect" : "Release to complete profile"}
            </Text>
          </Animated.View>
        </View>

        {isFounder && (
          <TeamManagementButton
            onPress={() => router.push("/admin" as any)}
            colors={colors}
          />
        )}

        <View style={{ marginTop: tokens.spacing.xs }}>
          <EmailQuotaNavPill
            quota={emailQuota}
            colors={colors}
            onPress={() => setShowQuotaModal(true)}
          />
        </View>
      </View>

      <EmailQuotaDetailModal
        visible={showQuotaModal}
        quota={emailQuota}
        colors={colors}
        onClose={() => setShowQuotaModal(false)}
      />

      <CardEditModal
        visible={isEditModalOpen}
        onClose={() => setIsEditModalOpen(false)}
        onEditTargetIndustries={() => {
          setIsEditModalOpen(false);
          router.push({
            pathname: "/target-industries",
            params: { mode: "edit" },
          } as any);
        }}
        onEditProjects={() => {
          setIsEditModalOpen(false);
          router.push({
            pathname: "/projects",
            params: { mode: "edit" },
          } as any);
        }}
      />

      {/* Swipe-Left Logout Confirmation Modal */}
      <Modal
        visible={isLogoutModalOpen}
        transparent
        animationType="fade"
        onRequestClose={handleCancelLogout}
      >
        <View style={[styles.modalOverlay, { backgroundColor: colors.overlay }]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel logout"
            style={styles.modalBackdrop}
            onPress={handleCancelLogout}
          />
          <View
            style={[
              styles.logoutDialog,
              {
                backgroundColor: colors.surface,
                borderColor: colors.border,
              },
            ]}
          >
            <View
              style={[
                styles.logoutIconCircle,
                {
                  backgroundColor: colors.errorSoft,
                  borderColor: colors.errorBorder,
                },
              ]}
            >
              <LogOut size={20} color={colors.error} strokeWidth={1.85} />
            </View>
            <Text style={[styles.logoutTitle, { color: colors.text }]}>
              Log Out?
            </Text>
            <Text
              style={[styles.logoutSubtitle, { color: colors.textSecondary }]}
            >
              Are you sure you want to sign out of your Prospectra account?
            </Text>

            <View style={styles.logoutActionsRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel"
                disabled={isLoggingOut}
                onPress={handleCancelLogout}
                style={({ pressed }) => [
                  styles.logoutCancelBtn,
                  {
                    backgroundColor: colors.surfaceElevated,
                    borderColor: colors.border,
                    opacity: pressed || isLoggingOut ? 0.7 : 1,
                  },
                ]}
              >
                <Text style={[styles.logoutBtnText, { color: colors.text }]}>
                  Cancel
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Confirm Log Out"
                disabled={isLoggingOut}
                onPress={() => void handleConfirmLogout()}
                style={({ pressed }) => [
                  styles.logoutConfirmBtn,
                  {
                    backgroundColor: colors.error,
                    opacity: pressed || isLoggingOut ? 0.75 : 1,
                  },
                ]}
              >
                {isLoggingOut ? (
                  <ActivityIndicator size="small" color="#FFFFFF" />
                ) : (
                  <>
                    <LogOut size={14} color="#FFFFFF" strokeWidth={1.85} />
                    <Text style={[styles.logoutBtnText, { color: "#FFFFFF" }]}>
                      Log Out
                    </Text>
                  </>
                )}
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  screenContainer: {
    flex: 1,
    width: "100%",
    maxWidth: 420,
    alignSelf: "center",
    justifyContent: "center",
    alignItems: "center",
    paddingHorizontal: tokens.spacing.lg,
    paddingVertical: tokens.spacing.lg,
    gap: tokens.spacing.lg,
  },
  hintSlot: {
    width: "100%",
    minHeight: 28,
    marginTop: -tokens.spacing.md,
    alignItems: "center",
    justifyContent: "center",
    position: "relative",
  },
  hintWrap: {
    alignItems: "center",
    justifyContent: "center",
  },
  hintText: {
    fontFamily: "DMSansMedium",
    fontSize: tokens.fontSize.xs,
    letterSpacing: 0.3,
    lineHeight: 18,
    textAlign: "center",
  },
  dragPillOverlay: {
    position: "absolute",
  },
  dragPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: tokens.spacing.md,
    paddingVertical: 6,
    borderRadius: tokens.radius.full,
    borderWidth: 1,
  },
  dragPillText: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.xs,
    lineHeight: 16,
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
  logoutDialog: {
    width: "100%",
    maxWidth: 360,
    borderRadius: tokens.radius.xl,
    borderWidth: 1,
    padding: tokens.spacing.lg,
    alignItems: "center",
    gap: tokens.spacing.sm,
    ...tokens.shadow.lg,
  },
  logoutIconCircle: {
    width: 48,
    height: 48,
    borderRadius: tokens.radius.full,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: tokens.spacing.xs,
  },
  logoutTitle: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.lg,
    lineHeight: 24,
    textAlign: "center",
  },
  logoutSubtitle: {
    fontFamily: "DMSans",
    fontSize: tokens.fontSize.sm,
    lineHeight: 20,
    textAlign: "center",
    marginBottom: tokens.spacing.sm,
  },
  logoutActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: tokens.spacing.sm,
    width: "100%",
    marginTop: tokens.spacing.xs,
  },
  logoutCancelBtn: {
    flex: 1,
    height: 42,
    borderRadius: tokens.radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  logoutConfirmBtn: {
    flex: 1,
    height: 42,
    borderRadius: tokens.radius.md,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  logoutBtnText: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.sm,
    lineHeight: 20,
  },
});
