import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { StyleSheet, useColorScheme, View } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedProps,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import Svg, { Defs, LinearGradient, Path, Stop } from "react-native-svg";

import { useTheme } from "../../hooks/useTheme";

export interface PLoaderProps {
  /** Controls visibility with a smooth fade-in and fade-out. */
  isLoading: boolean;
  /** Covers the full screen with the theme background when true (default: true). */
  fullScreen?: boolean;
  /** Optional explicit P letter height in logical pixels (defaults to 64 full-screen, 40 inline). */
  size?: number;
  /** Optional stroke accent override. */
  color?: string;
  /** Optional callback invoked after the loader finishes fading out and hides. */
  onHidden?: () => void;
}

const AnimatedPath = Animated.createAnimatedComponent(Path);

const DRAW_DURATION_MS = 900;
const HOLD_DURATION_MS = 220;
const LOOP_FADE_MS = 260;
const EXIT_FADE_MS = 200;
const REDUCED_PULSE_MS = 1500;

interface PGeometry {
  svgW: number;
  svgH: number;
  stemX: number;
  topY: number;
  bottomY: number;
  pWidth: number;
  strokeWidth: number;
  pathLen: number;
  pPath: string;
}

function computePGeometry(fullScreen: boolean, explicitSize?: number): PGeometry {
  const pHeight = Math.max(16, explicitSize ?? (fullScreen ? 64 : 40));
  const bowlHeight = pHeight * 0.54;
  const radius = bowlHeight / 2;
  const barLen = pHeight * 0.28;
  const pWidth = barLen + radius;
  const strokeWidth = Math.max(2.2, Math.min(6.5, pHeight * 0.088));

  const pad = Math.ceil(strokeWidth * 2.5);
  const svgW = Math.ceil(pWidth + pad * 2);
  const svgH = Math.ceil(pHeight + pad * 2);

  const stemX = (svgW - pWidth) / 2;
  const topY = (svgH - pHeight) / 2;
  const bottomY = topY + pHeight;
  const joinY = topY + bowlHeight;
  const arcCenterX = stemX + barLen;

  const pathLen = pHeight + barLen + Math.PI * radius + barLen;

  const pPath = [
    `M ${stemX.toFixed(2)} ${bottomY.toFixed(2)}`,
    `L ${stemX.toFixed(2)} ${topY.toFixed(2)}`,
    `L ${arcCenterX.toFixed(2)} ${topY.toFixed(2)}`,
    `A ${radius.toFixed(2)} ${radius.toFixed(2)} 0 0 1 ${arcCenterX.toFixed(2)} ${joinY.toFixed(2)}`,
    `L ${stemX.toFixed(2)} ${joinY.toFixed(2)}`,
  ].join(" ");

  return {
    svgW,
    svgH,
    stemX,
    topY,
    bottomY,
    pWidth,
    strokeWidth,
    pathLen,
    pPath,
  };
}

/**
 * Minimal, refined loading indicator for Prospectra.
 * Cleanly traces the brand "P" mark in Prospectra's warm copper-amber palette on the UI thread.
 */
export default function PLoader({
  isLoading,
  fullScreen = true,
  size,
  color,
  onHidden,
}: PLoaderProps) {
  const colorScheme = useColorScheme();
  const isDark = colorScheme === "dark";
  const colors = useTheme();
  const reducedMotion = Boolean(useReducedMotion());
  const rawUid = useId();
  const gradientId = useMemo(
    () => `pStroke_${rawUid.replace(/[^a-zA-Z0-9_-]/g, "")}`,
    [rawUid],
  );

  const [shouldRender, setShouldRender] = useState(isLoading);

  const drawProgress = useSharedValue(0);
  const strokeOpacity = useSharedValue(1);
  const containerOpacity = useSharedValue(isLoading ? 1 : 0);
  const reducedOpacity = useSharedValue(1);

  const isLoadingShared = useSharedValue(isLoading);
  const isLoopActiveRef = useRef(false);
  const onHiddenRef = useRef(onHidden);
  onHiddenRef.current = onHidden;
  const runCycleRef = useRef<() => void>(() => {});

  const geo = useMemo(
    () => computePGeometry(fullScreen, size),
    [fullScreen, size],
  );

  const strokePrimary = color ?? colors.primary;
  const strokeDeep = color ?? colors.primaryDark;
  const strokeWarm = color ?? colors.secondary;

  const finishHide = useCallback(() => {
    isLoopActiveRef.current = false;
    setShouldRender(false);
    onHiddenRef.current?.();
  }, []);

  const handleCycleComplete = useCallback(() => {
    isLoopActiveRef.current = false;
    if (isLoadingShared.value) {
      runCycleRef.current();
    }
  }, [isLoadingShared]);

  const runCycle = useCallback(() => {
    if (isLoopActiveRef.current) return;
    isLoopActiveRef.current = true;
    drawProgress.value = 0;
    strokeOpacity.value = 1;

    drawProgress.value = withSequence(
      withTiming(1, {
        duration: DRAW_DURATION_MS,
        easing: Easing.inOut(Easing.cubic),
      }),
      withTiming(
        1,
        { duration: HOLD_DURATION_MS, easing: Easing.linear },
        (finished) => {
          if (!finished) return;
          strokeOpacity.value = withTiming(
            0,
            { duration: LOOP_FADE_MS, easing: Easing.out(Easing.quad) },
            (faded) => {
              if (!faded) return;
              if (isLoadingShared.value) {
                scheduleOnRN(handleCycleComplete);
              }
            },
          );
        },
      ),
    );
  }, [drawProgress, handleCycleComplete, isLoadingShared, strokeOpacity]);

  runCycleRef.current = runCycle;

  useEffect(() => {
    isLoadingShared.value = isLoading;

    if (isLoading) {
      setShouldRender(true);
      cancelAnimation(containerOpacity);
      containerOpacity.value = withTiming(1, {
        duration: 160,
        easing: Easing.out(Easing.quad),
      });

      if (reducedMotion) {
        cancelAnimation(drawProgress);
        cancelAnimation(strokeOpacity);
        isLoopActiveRef.current = false;
        drawProgress.value = 1;
        strokeOpacity.value = 1;
        reducedOpacity.value = 0.55;
        reducedOpacity.value = withRepeat(
          withTiming(1, {
            duration: REDUCED_PULSE_MS,
            easing: Easing.inOut(Easing.sin),
          }),
          -1,
          true,
        );
      } else if (!isLoopActiveRef.current) {
        cancelAnimation(reducedOpacity);
        reducedOpacity.value = 1;
        runCycle();
      }
    } else if (shouldRender) {
      cancelAnimation(reducedOpacity);
      containerOpacity.value = withTiming(
        0,
        { duration: EXIT_FADE_MS, easing: Easing.out(Easing.quad) },
        (hidden) => {
          if (hidden) {
            scheduleOnRN(finishHide);
          }
        },
      );
    }
  }, [
    containerOpacity,
    drawProgress,
    finishHide,
    isLoading,
    isLoadingShared,
    reducedMotion,
    reducedOpacity,
    runCycle,
    shouldRender,
    strokeOpacity,
  ]);

  useEffect(() => {
    return () => {
      isLoopActiveRef.current = false;
      cancelAnimation(drawProgress);
      cancelAnimation(strokeOpacity);
      cancelAnimation(containerOpacity);
      cancelAnimation(reducedOpacity);
    };
  }, [containerOpacity, drawProgress, reducedOpacity, strokeOpacity]);

  const { pathLen } = geo;

  const containerAnimatedStyle = useAnimatedStyle(() => {
    "worklet";
    return {
      opacity: containerOpacity.value,
    };
  });

  const activeStrokeProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return {
        strokeDashoffset: 0,
        strokeOpacity: reducedOpacity.value,
      };
    }
    const p = drawProgress.value;
    return {
      strokeDashoffset: Math.max(0, pathLen * (1 - p)),
      strokeOpacity: p > 0.005 ? strokeOpacity.value : 0,
    };
  }, [pathLen, reducedMotion]);

  const softGlowProps = useAnimatedProps(() => {
    "worklet";
    const baseGlow = isDark ? 0.14 : 0.08;
    if (reducedMotion) {
      return {
        strokeDashoffset: 0,
        strokeOpacity: reducedOpacity.value * baseGlow,
      };
    }
    const p = drawProgress.value;
    return {
      strokeDashoffset: Math.max(0, pathLen * (1 - p)),
      strokeOpacity: p > 0.005 ? strokeOpacity.value * baseGlow : 0,
    };
  }, [isDark, pathLen, reducedMotion]);

  if (!shouldRender) {
    return null;
  }

  return (
    <Animated.View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading"
      accessibilityLiveRegion="polite"
      pointerEvents={isLoading ? "auto" : "none"}
      style={[
        fullScreen ? styles.fullScreenContainer : styles.inlineContainer,
        { backgroundColor: fullScreen ? colors.background : "transparent" },
        containerAnimatedStyle,
      ]}
    >
      <View style={styles.markWrap}>
        <Svg
          width={geo.svgW}
          height={geo.svgH}
          viewBox={`0 0 ${geo.svgW} ${geo.svgH}`}
        >
          <Defs>
            <LinearGradient
              id={gradientId}
              gradientUnits="userSpaceOnUse"
              x1={geo.stemX}
              y1={geo.bottomY}
              x2={geo.stemX + geo.pWidth}
              y2={geo.topY}
            >
              <Stop offset="0%" stopColor={strokeDeep} stopOpacity="1" />
              <Stop offset="55%" stopColor={strokePrimary} stopOpacity="1" />
              <Stop offset="100%" stopColor={strokeWarm} stopOpacity="1" />
            </LinearGradient>
          </Defs>

          {/* Subtle grounded P guide track */}
          <Path
            d={geo.pPath}
            fill="none"
            stroke={colors.border}
            strokeWidth={geo.strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeOpacity={isDark ? 0.65 : 0.75}
          />

          {/* Delicate soft warm halo */}
          <AnimatedPath
            d={geo.pPath}
            fill="none"
            stroke={strokePrimary}
            strokeWidth={geo.strokeWidth * 2.1}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={geo.pathLen}
            animatedProps={softGlowProps}
          />

          {/* Clean primary copper-amber P stroke */}
          <AnimatedPath
            d={geo.pPath}
            fill="none"
            stroke={`url(#${gradientId})`}
            strokeWidth={geo.strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={geo.pathLen}
            animatedProps={activeStrokeProps}
          />
        </Svg>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fullScreenContainer: {
    ...StyleSheet.absoluteFill,
    zIndex: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  inlineContainer: {
    alignItems: "center",
    justifyContent: "center",
  },
  markWrap: {
    alignItems: "center",
    justifyContent: "center",
  },
});
