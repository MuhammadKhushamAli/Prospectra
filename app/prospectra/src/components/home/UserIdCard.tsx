import { useCallback, useMemo, useRef } from "react";
import { StyleSheet } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { scheduleOnRN } from "react-native-worklets";
import Animated from "react-native-reanimated";

import { CardFront } from "./CardFront";
import { CardBack } from "./CardBack";
import type { UserIdCardProfile } from "../../types/profile";

interface UserIdCardProps {
  profile: UserIdCardProfile | null;
  displayName: string;
  userInitial: string;
  complete: boolean;
  panGesture: any;
  cardDragAnimatedStyle: any;
  frontFaceAnimatedStyle: any;
  backFaceAnimatedStyle: any;
  onNavigate: () => void;
  onEdit?: () => void;
  colors: any;
}

export function UserIdCard({
  profile,
  displayName,
  userInitial,
  complete,
  panGesture,
  cardDragAnimatedStyle,
  frontFaceAnimatedStyle,
  backFaceAnimatedStyle,
  onNavigate,
  onEdit,
  colors,
}: UserIdCardProps) {
  const lastEditPressRef = useRef<number>(0);

  const handleEditPress = useCallback(() => {
    if (!onEdit) return;
    const now = Date.now();
    if (now - lastEditPressRef.current < 350) return;
    lastEditPressRef.current = now;
    onEdit();
  }, [onEdit]);

  const handleCardTap = useCallback(() => {
    if (Date.now() - lastEditPressRef.current < 450) return;
    onNavigate();
  }, [onNavigate]);

  const editTapGesture = useMemo(
    () =>
      Gesture.Tap()
        .maxDuration(350)
        .onEnd(() => {
          "worklet";
          scheduleOnRN(handleEditPress);
        }),
    [handleEditPress],
  );

  const tapGesture = useMemo(
    () =>
      Gesture.Tap()
        .maxDuration(250)
        .requireExternalGestureToFail(editTapGesture)
        .onEnd(() => {
          "worklet";
          scheduleOnRN(handleCardTap);
        }),
    [editTapGesture, handleCardTap],
  );

  const composedGesture = Gesture.Race(panGesture, tapGesture);

  return (
    <GestureDetector gesture={composedGesture}>
      <Animated.View
        accessible
        accessibilityRole="button"
        accessibilityLabel={
          complete
            ? `Prospectra ID card for ${profile?.name}, ${profile?.role} at ${profile?.organizationName}. Swipe left to open prospecting, or swipe right to log out.`
            : "Profile not set up. Swipe left to complete your profile, or swipe right to log out."
        }
        accessibilityActions={[
          {
            name: "activate",
            label: complete ? "Open prospecting" : "Complete profile",
          },
        ]}
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === "activate") {
            onNavigate();
          }
        }}
        style={[styles.cardWrapper, cardDragAnimatedStyle]}
      >
        <CardFront
          profile={profile}
          displayName={displayName}
          userInitial={userInitial}
          colors={colors}
          animatedStyle={frontFaceAnimatedStyle}
          pointerEvents={complete ? "auto" : "none"}
          onEdit={complete && onEdit ? handleEditPress : undefined}
          editGesture={complete && onEdit ? editTapGesture : undefined}
        />

        <CardBack
          colors={colors}
          animatedStyle={backFaceAnimatedStyle}
          pointerEvents={!complete ? "auto" : "none"}
        />
      </Animated.View>
    </GestureDetector>
  );
}

const CARD_MIN_HEIGHT = 400;

const styles = StyleSheet.create({
  cardWrapper: {
    width: "100%",
    minHeight: CARD_MIN_HEIGHT,
    position: "relative",
  },
});
