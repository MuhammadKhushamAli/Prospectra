import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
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
import Svg, {
  Circle,
  Defs,
  Line,
  LinearGradient,
  Path,
  RadialGradient,
  Stop,
} from "react-native-svg";

import { useTheme } from "../../hooks/useTheme";

export interface PLoaderProps {
  /** Controls visibility. When switched to false mid-cycle, completes the current P draw before fading out. */
  isLoading: boolean;
  /** Covers the full screen with the solid theme background when true (default: true). */
  fullScreen?: boolean;
  /** Optional explicit P letter height in logical pixels. Defaults to ~24% of screen height. */
  size?: number;
  /** Optional callback invoked after the loader finishes fading out and hides. */
  onHidden?: () => void;
}

const AnimatedPath = Animated.createAnimatedComponent(Path);
const AnimatedCircle = Animated.createAnimatedComponent(Circle);
const AnimatedLine = Animated.createAnimatedComponent(Line);

// Animation phase timings (milliseconds)
const PHASE_1_RISE_MS = 1000;
const PHASE_2_BOWL_MS = 700;
const PHASE_3_HOLD_MS = 600;
const PHASE_4_LOOP_FADE_MS = 250;
const EXIT_FADE_MS = 280;
const REDUCED_PULSE_MS = 1800;

// Normalized breakpoints along the single shared progress value [0..1]
const P1_END = 0.5;
const P2_END = 0.8;

interface PGeometry {
  canvasW: number;
  canvasH: number;
  pHeight: number;
  pWidth: number;
  strokeWidth: number;
  stemX: number;
  topY: number;
  bottomY: number;
  joinY: number;
  entryY: number;
  arcCenterX: number;
  arcCenterY: number;
  barLen: number;
  radius: number;
  lEntry: number;
  lStem: number;
  lTop: number;
  lArc: number;
  lBot: number;
  lP: number;
  lTotal: number;
  trailLen: number;
  pPath: string;
}

/**
 * Computes responsive geometry for the centered "P" and incoming light beam
 * so the letter is centered across small (360x640) and tall (430x932+) devices.
 */
function computeGeometry(
  screenW: number,
  screenH: number,
  insetTop: number,
  insetBottom: number,
  fullScreen: boolean,
  explicitSize?: number,
): PGeometry {
  const safeH = Math.max(320, screenH - insetTop - insetBottom);
  const defaultPHeight = Math.round(
    Math.min(220, Math.max(132, screenH * 0.24)),
  );
  const pHeight = explicitSize
    ? Math.max(48, explicitSize)
    : defaultPHeight;

  // Bowl joins the stem at ~52.5% of the P's height (true round semicircular arc)
  const bowlHeight = pHeight * 0.525;
  const radius = bowlHeight / 2;
  const barLen = pHeight * 0.27;
  const pWidth = barLen + radius;
  const strokeWidth = Math.max(3.5, Math.min(12, pHeight * 0.056));

  const canvasW = fullScreen ? screenW : Math.ceil(pWidth + strokeWidth * 10);
  const canvasH = fullScreen ? screenH : Math.ceil(pHeight * 1.65);

  const cx = canvasW / 2;
  const cy = fullScreen ? insetTop + safeH / 2 : canvasH / 2;

  const stemX = cx - pWidth / 2;
  const topY = cy - pHeight / 2;
  const bottomY = cy + pHeight / 2;
  const joinY = topY + bowlHeight;
  const arcCenterX = stemX + barLen;
  const arcCenterY = topY + radius;

  // Beam starts below the bottom edge of the screen (or container bottom when inline)
  const entryY = fullScreen ? canvasH + strokeWidth * 4 : canvasH + strokeWidth * 2;

  const lEntry = Math.max(1, entryY - bottomY);
  const lStem = pHeight;
  const lTop = barLen;
  const lArc = Math.PI * radius;
  const lBot = barLen;
  const lP = lStem + lTop + lArc + lBot;
  const lTotal = lEntry + lP;
  const trailLen = Math.min(lEntry * 0.72, pHeight * 0.85);

  // Single continuous SVG path: stem bottom -> stem top -> top shoulder -> clockwise semicircle -> stem join
  const pPath = [
    `M ${stemX.toFixed(2)} ${bottomY.toFixed(2)}`,
    `L ${stemX.toFixed(2)} ${topY.toFixed(2)}`,
    `L ${arcCenterX.toFixed(2)} ${topY.toFixed(2)}`,
    `A ${radius.toFixed(2)} ${radius.toFixed(2)} 0 0 1 ${arcCenterX.toFixed(2)} ${joinY.toFixed(2)}`,
    `L ${stemX.toFixed(2)} ${joinY.toFixed(2)}`,
  ].join(" ");

  return {
    canvasW,
    canvasH,
    pHeight,
    pWidth,
    strokeWidth,
    stemX,
    topY,
    bottomY,
    joinY,
    entryY,
    arcCenterX,
    arcCenterY,
    barLen,
    radius,
    lEntry,
    lStem,
    lTop,
    lArc,
    lBot,
    lP,
    lTotal,
    trailLen,
    pPath,
  };
}

/**
 * Standalone animated loading screen/component for Prospectra.
 * Draws the letter "P" with a rising beam of light on the UI thread at 60fps.
 */
export default function PLoader({
  isLoading,
  fullScreen = true,
  size,
  onHidden,
}: PLoaderProps) {
  const colors = useTheme();
  const insets = useSafeAreaInsets();
  const { width: screenW, height: screenH } = useWindowDimensions();
  const reducedMotion = useReducedMotion();

  // Keeps the component mounted while finishing the current draw cycle + exit fade
  const [shouldRender, setShouldRender] = useState(isLoading);

  // Single shared progress value [0..1] synchronizing beam, glow layers, and leading tip
  const progress = useSharedValue(0);
  const cycleOpacity = useSharedValue(1);
  const containerOpacity = useSharedValue(isLoading ? 1 : 0);
  const reducedPulse = useSharedValue(1);

  // UI-thread mirrors so active draw cycles never cut mid-draw and rapid toggles stay in sync
  const isLoadingShared = useSharedValue(isLoading);
  const isCycleRunningRef = useRef(false);
  const onHiddenRef = useRef(onHidden);
  onHiddenRef.current = onHidden;
  const startCycleRef = useRef<() => void>(() => {});

  // Theme tokens: solid background, 100% accent core, softer tint of the same hue for glow
  const backgroundColor = colors.background;
  const coreColor = colors.accent;
  const glowColor = colors.secondary;

  const geo = useMemo(
    () =>
      computeGeometry(
        screenW,
        screenH,
        insets.top,
        insets.bottom,
        fullScreen,
        size,
      ),
    [screenW, screenH, insets.top, insets.bottom, fullScreen, size],
  );

  const handleFinishHide = useCallback(() => {
    isCycleRunningRef.current = false;
    setShouldRender(false);
    onHiddenRef.current?.();
  }, []);

  const handleCycleEnded = useCallback(() => {
    isCycleRunningRef.current = false;
    if (isLoadingShared.value) {
      startCycleRef.current();
    }
  }, [isLoadingShared]);

  // Starts one full UI-thread draw-hold cycle; decides loop vs graceful exit at cycle end
  const startCycle = useCallback(() => {
    if (isCycleRunningRef.current) return;
    isCycleRunningRef.current = true;
    progress.value = 0;
    cycleOpacity.value = 1;

    progress.value = withSequence(
      // Phase 1: Light rises from bottom edge & draws stem (~1.0s, easeOutCubic)
      withTiming(P1_END, {
        duration: PHASE_1_RISE_MS,
        easing: Easing.out(Easing.cubic),
      }),
      // Phase 2: Sweeps clockwise to form the round bowl (~0.7s, easeInOutCubic)
      withTiming(P2_END, {
        duration: PHASE_2_BOWL_MS,
        easing: Easing.inOut(Easing.cubic),
      }),
      // Phase 3: Hold completed P with subtle breathing glow (~0.6s)
      withTiming(
        1,
        {
          duration: PHASE_3_HOLD_MS,
          easing: Easing.linear,
        },
        (finished) => {
          if (!finished) return;

          if (isLoadingShared.value) {
            // Phase 4 (Loop): Fade P out cleanly (~250ms), then trigger next cycle
            cycleOpacity.value = withTiming(
              0,
              {
                duration: PHASE_4_LOOP_FADE_MS,
                easing: Easing.out(Easing.quad),
              },
              (fadedOut) => {
                if (!fadedOut) return;
                if (isLoadingShared.value) {
                  scheduleOnRN(handleCycleEnded);
                } else {
                  containerOpacity.value = withTiming(
                    0,
                    {
                      duration: EXIT_FADE_MS,
                      easing: Easing.out(Easing.quad),
                    },
                    (hidden) => {
                      if (hidden) {
                        scheduleOnRN(handleFinishHide);
                      }
                    },
                  );
                }
              },
            );
          } else {
            // Loading finished: completed P fades out smoothly without mid-draw cut
            containerOpacity.value = withTiming(
              0,
              {
                duration: EXIT_FADE_MS,
                easing: Easing.out(Easing.quad),
              },
              (hidden) => {
                if (hidden) {
                  scheduleOnRN(handleFinishHide);
                }
              },
            );
          }
        },
      ),
    );
  }, [
    cycleOpacity,
    containerOpacity,
    handleCycleEnded,
    handleFinishHide,
    isLoadingShared,
    progress,
  ]);

  startCycleRef.current = startCycle;

  // Synchronize isLoading prop & reduced-motion mode cleanly
  useEffect(() => {
    isLoadingShared.value = isLoading;

    if (isLoading) {
      setShouldRender(true);
      cancelAnimation(containerOpacity);
      containerOpacity.value = withTiming(1, {
        duration: 180,
        easing: Easing.out(Easing.quad),
      });

      if (reducedMotion) {
        cancelAnimation(progress);
        cancelAnimation(cycleOpacity);
        isCycleRunningRef.current = false;
        progress.value = 1;
        cycleOpacity.value = 1;
        reducedPulse.value = 0.72;
        reducedPulse.value = withRepeat(
          withTiming(1, {
            duration: REDUCED_PULSE_MS,
            easing: Easing.inOut(Easing.sin),
          }),
          -1,
          true,
        );
      } else if (!isCycleRunningRef.current) {
        cancelAnimation(reducedPulse);
        reducedPulse.value = 1;
        startCycle();
      }
    } else if (shouldRender) {
      if (reducedMotion) {
        cancelAnimation(reducedPulse);
        containerOpacity.value = withTiming(
          0,
          {
            duration: EXIT_FADE_MS,
            easing: Easing.out(Easing.quad),
          },
          (hidden) => {
            if (hidden) {
              scheduleOnRN(handleFinishHide);
            }
          },
        );
      }
      // In full-motion mode, do not interrupt: active cycle finishes P then fades out.
    }
  }, [
    isLoading,
    reducedMotion,
    shouldRender,
    containerOpacity,
    cycleOpacity,
    isLoadingShared,
    progress,
    reducedPulse,
    startCycle,
    handleFinishHide,
  ]);

  // Cleanup all UI-thread animations on unmount (zero leaks, zero running timers)
  useEffect(() => {
    return () => {
      isCycleRunningRef.current = false;
      cancelAnimation(progress);
      cancelAnimation(cycleOpacity);
      cancelAnimation(containerOpacity);
      cancelAnimation(reducedPulse);
    };
  }, [progress, cycleOpacity, containerOpacity, reducedPulse]);

  // Helper values captured by worklets
  const {
    stemX,
    topY,
    bottomY,
    joinY,
    entryY,
    arcCenterX,
    arcCenterY,
    radius,
    lEntry,
    lStem,
    lTop,
    lArc,
    lBot,
    lP,
    trailLen,
    strokeWidth,
  } = geo;

  // Container fade style (handles smooth appearance and final exit fade)
  const containerAnimatedStyle = useAnimatedStyle(() => {
    "worklet";
    return {
      opacity: containerOpacity.value,
    };
  });

  // Cycle opacity wrapper (handles Phase 4 loop fade and reduced-motion pulse)
  const svgWrapperAnimatedStyle = useAnimatedStyle(() => {
    "worklet";
    return {
      opacity: reducedMotion ? reducedPulse.value : cycleOpacity.value,
    };
  });

  // Core P stroke (100% accent color)
  const corePathProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return { strokeDashoffset: 0, strokeOpacity: 1 };
    }
    const p = progress.value;
    let drawnP = 0;
    if (p <= P1_END) {
      const t1 = p / P1_END;
      const dist = t1 * (lEntry + lStem);
      drawnP = Math.max(0, dist - lEntry);
    } else if (p <= P2_END) {
      const t2 = (p - P1_END) / (P2_END - P1_END);
      drawnP = lStem + t2 * (lTop + lArc + lBot);
    } else {
      drawnP = lP;
    }

    return {
      strokeDashoffset: Math.max(0, lP - drawnP),
      strokeOpacity: drawnP > 0.5 ? 1 : 0,
    };
  }, [reducedMotion, lEntry, lStem, lTop, lArc, lBot, lP]);

  // Mid glow layer (softer tint of accent hue, ~36% opacity, pulses ~8% during hold)
  const midGlowPathProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return {
        strokeDashoffset: 0,
        strokeWidth: strokeWidth * 2.15,
        strokeOpacity: 0.32,
      };
    }
    const p = progress.value;
    let drawnP = 0;
    let glowBoost = 1;

    if (p <= P1_END) {
      const t1 = p / P1_END;
      const dist = t1 * (lEntry + lStem);
      drawnP = Math.max(0, dist - lEntry);
    } else if (p <= P2_END) {
      const t2 = (p - P1_END) / (P2_END - P1_END);
      drawnP = lStem + t2 * (lTop + lArc + lBot);
      // Slight brightening as the bowl closes back onto the stem
      if (t2 > 0.7) {
        glowBoost = 1 + ((t2 - 0.7) / 0.3) * 0.14;
      }
    } else {
      drawnP = lP;
      const t3 = (p - P2_END) / (1 - P2_END);
      const pulse = Math.sin(t3 * Math.PI);
      glowBoost = 1 + pulse * 0.08;
    }

    return {
      strokeDashoffset: Math.max(0, lP - drawnP),
      strokeWidth: strokeWidth * 2.15 * glowBoost,
      strokeOpacity: drawnP > 0.5 ? Math.min(0.4, 0.34 * glowBoost) : 0,
    };
  }, [reducedMotion, lEntry, lStem, lTop, lArc, lBot, lP, strokeWidth]);

  // Inner bloom glow layer (closest halo around core, ~38% opacity, pulses ~8% during hold)
  const innerGlowPathProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return {
        strokeDashoffset: 0,
        strokeWidth: strokeWidth * 1.48,
        strokeOpacity: 0.36,
      };
    }
    const p = progress.value;
    let drawnP = 0;
    let glowBoost = 1;

    if (p <= P1_END) {
      const t1 = p / P1_END;
      const dist = t1 * (lEntry + lStem);
      drawnP = Math.max(0, dist - lEntry);
    } else if (p <= P2_END) {
      const t2 = (p - P1_END) / (P2_END - P1_END);
      drawnP = lStem + t2 * (lTop + lArc + lBot);
      if (t2 > 0.7) {
        glowBoost = 1 + ((t2 - 0.7) / 0.3) * 0.12;
      }
    } else {
      drawnP = lP;
      const t3 = (p - P2_END) / (1 - P2_END);
      const pulse = Math.sin(t3 * Math.PI);
      glowBoost = 1 + pulse * 0.08;
    }

    return {
      strokeDashoffset: Math.max(0, lP - drawnP),
      strokeWidth: strokeWidth * 1.48 * glowBoost,
      strokeOpacity: drawnP > 0.5 ? Math.min(0.4, 0.36 * glowBoost) : 0,
    };
  }, [reducedMotion, lEntry, lStem, lTop, lArc, lBot, lP, strokeWidth]);

  // Outer wide glow layer (softer tint of accent hue, ~25% opacity, pulses ~8% during hold)
  const outerGlowPathProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return {
        strokeDashoffset: 0,
        strokeWidth: strokeWidth * 3.8,
        strokeOpacity: 0.22,
      };
    }
    const p = progress.value;
    let drawnP = 0;
    let glowBoost = 1;

    if (p <= P1_END) {
      const t1 = p / P1_END;
      const dist = t1 * (lEntry + lStem);
      drawnP = Math.max(0, dist - lEntry);
    } else if (p <= P2_END) {
      const t2 = (p - P1_END) / (P2_END - P1_END);
      drawnP = lStem + t2 * (lTop + lArc + lBot);
      if (t2 > 0.7) {
        glowBoost = 1 + ((t2 - 0.7) / 0.3) * 0.15;
      }
    } else {
      drawnP = lP;
      const t3 = (p - P2_END) / (1 - P2_END);
      const pulse = Math.sin(t3 * Math.PI);
      glowBoost = 1 + pulse * 0.08;
    }

    return {
      strokeDashoffset: Math.max(0, lP - drawnP),
      strokeWidth: strokeWidth * 3.8 * glowBoost,
      strokeOpacity: drawnP > 0.5 ? Math.min(0.32, 0.25 * glowBoost) : 0,
    };
  }, [reducedMotion, lEntry, lStem, lTop, lArc, lBot, lP, strokeWidth]);

  // Rising incoming beam trail (travels from below bottom edge up into the P stem, then fades cleanly)
  const entryBeamCoreProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return { x1: stemX, y1: entryY, x2: stemX, y2: entryY, strokeOpacity: 0 };
    }
    const p = progress.value;
    if (p >= P1_END) {
      return { x1: stemX, y1: bottomY, x2: stemX, y2: bottomY, strokeOpacity: 0 };
    }
    const t1 = p / P1_END;
    const dist = t1 * (lEntry + lStem);
    const headY = Math.max(bottomY, entryY - dist);
    const tailY = Math.min(entryY, entryY - Math.max(0, dist - trailLen));

    // Smoothly dissolve once the tail crosses bottomY
    const remaining = Math.max(0, tailY - headY);
    const fadeFactor =
      dist > lEntry
        ? Math.max(0, 1 - (dist - lEntry) / Math.max(1, trailLen))
        : 1;

    return {
      x1: stemX,
      y1: tailY,
      x2: stemX,
      y2: headY,
      strokeOpacity: remaining > 1 ? fadeFactor * 0.95 : 0,
    };
  }, [reducedMotion, stemX, entryY, bottomY, lEntry, lStem, trailLen]);

  const entryBeamGlowProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return { x1: stemX, y1: entryY, x2: stemX, y2: entryY, strokeOpacity: 0 };
    }
    const p = progress.value;
    if (p >= P1_END) {
      return { x1: stemX, y1: bottomY, x2: stemX, y2: bottomY, strokeOpacity: 0 };
    }
    const t1 = p / P1_END;
    const dist = t1 * (lEntry + lStem);
    const headY = Math.max(bottomY, entryY - dist);
    const tailY = Math.min(entryY, entryY - Math.max(0, dist - trailLen));
    const remaining = Math.max(0, tailY - headY);
    const fadeFactor =
      dist > lEntry
        ? Math.max(0, 1 - (dist - lEntry) / Math.max(1, trailLen))
        : 1;

    return {
      x1: stemX,
      y1: tailY,
      x2: stemX,
      y2: headY,
      strokeOpacity: remaining > 1 ? fadeFactor * 0.35 : 0,
    };
  }, [reducedMotion, stemX, entryY, bottomY, lEntry, lStem, trailLen]);

  // Leading light tip (core circle) positioned analytically on the path in O(1)
  const tipCoreProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return { cx: stemX, cy: joinY, r: 0, fillOpacity: 0 };
    }
    const p = progress.value;
    let tipX = stemX;
    let tipY = entryY;
    let opacity = 1;

    if (p <= P1_END) {
      const t1 = p / P1_END;
      const dist = t1 * (lEntry + lStem);
      tipX = stemX;
      tipY = entryY - dist;
      opacity = Math.min(1, t1 * 8);
    } else if (p <= P2_END) {
      const t2 = (p - P1_END) / (P2_END - P1_END);
      const bowlDist = t2 * (lTop + lArc + lBot);
      if (bowlDist <= lTop) {
        tipX = stemX + bowlDist;
        tipY = topY;
      } else if (bowlDist <= lTop + lArc) {
        const sArc = bowlDist - lTop;
        const angle = -Math.PI / 2 + sArc / radius;
        tipX = arcCenterX + radius * Math.cos(angle);
        tipY = arcCenterY + radius * Math.sin(angle);
      } else {
        const sBot = bowlDist - lTop - lArc;
        tipX = arcCenterX - sBot;
        tipY = joinY;
      }
      opacity = 1;
    } else {
      // Gently dissolve leading tip into the joined stem during Phase 3
      const t3 = (p - P2_END) / (1 - P2_END);
      tipX = stemX;
      tipY = joinY;
      opacity = Math.max(0, 1 - t3 * 3.2);
    }

    return {
      cx: tipX,
      cy: tipY,
      r: strokeWidth * 0.68,
      fillOpacity: opacity,
    };
  }, [
    reducedMotion,
    stemX,
    topY,
    joinY,
    entryY,
    arcCenterX,
    arcCenterY,
    radius,
    lEntry,
    lStem,
    lTop,
    lArc,
    lBot,
    strokeWidth,
  ]);

  // Leading light tip outer soft radial halo
  const tipHaloProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return { cx: stemX, cy: joinY, r: 0, fillOpacity: 0 };
    }
    const p = progress.value;
    let tipX = stemX;
    let tipY = entryY;
    let opacity = 0.4;
    let radiusBoost = 1;

    if (p <= P1_END) {
      const t1 = p / P1_END;
      const dist = t1 * (lEntry + lStem);
      tipX = stemX;
      tipY = entryY - dist;
      opacity = Math.min(0.4, t1 * 3.2);
    } else if (p <= P2_END) {
      const t2 = (p - P1_END) / (P2_END - P1_END);
      const bowlDist = t2 * (lTop + lArc + lBot);
      if (bowlDist <= lTop) {
        tipX = stemX + bowlDist;
        tipY = topY;
      } else if (bowlDist <= lTop + lArc) {
        const sArc = bowlDist - lTop;
        const angle = -Math.PI / 2 + sArc / radius;
        tipX = arcCenterX + radius * Math.cos(angle);
        tipY = arcCenterY + radius * Math.sin(angle);
      } else {
        const sBot = bowlDist - lTop - lArc;
        tipX = arcCenterX - sBot;
        tipY = joinY;
      }
      // Slight halo bloom as the bowl meets the stem
      if (t2 > 0.72) {
        const closeT = (t2 - 0.72) / 0.28;
        radiusBoost = 1 + closeT * 0.28;
        opacity = 0.4 + closeT * 0.14;
      }
    } else {
      const t3 = (p - P2_END) / (1 - P2_END);
      tipX = stemX;
      tipY = joinY;
      radiusBoost = 1.28 - t3 * 0.2;
      opacity = Math.max(0, 0.54 * (1 - t3 * 2.5));
    }

    return {
      cx: tipX,
      cy: tipY,
      r: strokeWidth * 2.6 * radiusBoost,
      fillOpacity: opacity,
    };
  }, [
    reducedMotion,
    stemX,
    topY,
    joinY,
    entryY,
    arcCenterX,
    arcCenterY,
    radius,
    lEntry,
    lStem,
    lTop,
    lArc,
    lBot,
    strokeWidth,
  ]);

  if (!shouldRender) {
    return null;
  }

  return (
    <Animated.View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Loading Prospectra"
      accessibilityLiveRegion="polite"
      pointerEvents={isLoading ? "auto" : "none"}
      style={[
        fullScreen ? styles.fullScreenContainer : styles.inlineContainer,
        { backgroundColor: fullScreen ? backgroundColor : "transparent" },
        containerAnimatedStyle,
      ]}
    >
      <Animated.View style={[styles.svgHost, svgWrapperAnimatedStyle]}>
        <Svg
          width={geo.canvasW}
          height={geo.canvasH}
          viewBox={`0 0 ${geo.canvasW} ${geo.canvasH}`}
        >
          <Defs>
            {/* Vertical fading trail gradient for the rising beam */}
            <LinearGradient id="pLoaderBeamTrail" x1="0" y1="1" x2="0" y2="0">
              <Stop offset="0%" stopColor={glowColor} stopOpacity="0" />
              <Stop offset="55%" stopColor={glowColor} stopOpacity="0.45" />
              <Stop offset="100%" stopColor={coreColor} stopOpacity="1" />
            </LinearGradient>

            {/* Radial soft halo for the leading light tip (accent hue only, never white) */}
            <RadialGradient id="pLoaderTipHalo" cx="50%" cy="50%" r="50%">
              <Stop offset="0%" stopColor={coreColor} stopOpacity="0.85" />
              <Stop offset="45%" stopColor={glowColor} stopOpacity="0.38" />
              <Stop offset="100%" stopColor={glowColor} stopOpacity="0" />
            </RadialGradient>
          </Defs>

          {/* Incoming rising light beam (glow + core) from bottom edge into stem */}
          <AnimatedLine
            animatedProps={entryBeamGlowProps}
            stroke="url(#pLoaderBeamTrail)"
            strokeWidth={strokeWidth * 3.1}
            strokeLinecap="round"
          />
          <AnimatedLine
            animatedProps={entryBeamCoreProps}
            stroke="url(#pLoaderBeamTrail)"
            strokeWidth={strokeWidth * 0.95}
            strokeLinecap="round"
          />

          {/* Stacked glow layers underneath the continuous P path */}
          <AnimatedPath
            d={geo.pPath}
            fill="none"
            stroke={glowColor}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={geo.lP}
            animatedProps={outerGlowPathProps}
          />
          <AnimatedPath
            d={geo.pPath}
            fill="none"
            stroke={glowColor}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={geo.lP}
            animatedProps={midGlowPathProps}
          />
          <AnimatedPath
            d={geo.pPath}
            fill="none"
            stroke={glowColor}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={geo.lP}
            animatedProps={innerGlowPathProps}
          />

          {/* Core crisp "P" light line (100% theme accent) */}
          <AnimatedPath
            d={geo.pPath}
            fill="none"
            stroke={coreColor}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={geo.lP}
            animatedProps={corePathProps}
          />

          {/* Leading glowing light tip (radial halo + accent core) */}
          <AnimatedCircle
            fill="url(#pLoaderTipHalo)"
            animatedProps={tipHaloProps}
          />
          <AnimatedCircle fill={coreColor} animatedProps={tipCoreProps} />
        </Svg>
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fullScreenContainer: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  inlineContainer: {
    alignItems: "center",
    justifyContent: "center",
  },
  svgHost: {
    alignItems: "center",
    justifyContent: "center",
  },
});
