import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  StyleSheet,
  Text,
  useColorScheme,
  useWindowDimensions,
  View,
} from "react-native";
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
  Rect,
  Stop,
} from "react-native-svg";

import { tokens } from "../../constants/theme";
import { useTheme } from "../../hooks/useTheme";

export interface PLoaderProps {
  /** Controls visibility. When switched to false mid-cycle, completes the current P draw before fading out. */
  isLoading: boolean;
  /** Covers the full screen with the theme background when true (default: true). */
  fullScreen?: boolean;
  /** Optional explicit P letter height in logical pixels. Values below 40 render a compact inline badge-free loader. */
  size?: number;
  /** Optional stroke/glow accent override (e.g. colors.onPrimary inside filled primary buttons). */
  color?: string;
  /** Optional callback invoked after the loader finishes fading out and hides. */
  onHidden?: () => void;
}

const AnimatedPath = Animated.createAnimatedComponent(Path);
const AnimatedCircle = Animated.createAnimatedComponent(Circle);
const AnimatedRect = Animated.createAnimatedComponent(Rect);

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
  cx: number;
  cy: number;
  pHeight: number;
  pWidth: number;
  strokeWidth: number;
  emblemW: number;
  emblemH: number;
  emblemX: number;
  emblemY: number;
  stemX: number;
  topY: number;
  bottomY: number;
  joinY: number;
  entryY: number;
  arcCenterX: number;
  arcCenterY: number;
  barLen: number;
  radius: number;
  radarOuterR: number;
  radarInnerR: number;
  radarOuterArc: string;
  radarInnerArc: string;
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
 * Computes responsive geometry for the centered "P", frosted glass emblem stage,
 * subtle radar arcs, and rising copper-amber beam across small (360x640) and tall (430x932+) screens.
 */
function computeGeometry(
  screenW: number,
  screenH: number,
  insetTop: number,
  insetBottom: number,
  fullScreen: boolean,
  explicitSize?: number,
): PGeometry {
  const isCompact = !fullScreen && explicitSize !== undefined && explicitSize < 40;
  const safeH = Math.max(320, screenH - insetTop - insetBottom);
  const defaultPHeight = fullScreen
    ? Math.round(Math.min(196, Math.max(120, screenH * 0.22)))
    : Math.round(Math.min(136, Math.max(96, screenH * 0.16)));
  const pHeight = explicitSize
    ? Math.max(isCompact ? 12 : 48, explicitSize)
    : defaultPHeight;

  // Bowl joins the stem at ~52.5% of the P's height (true round semicircular arc)
  const bowlHeight = pHeight * 0.525;
  const radius = bowlHeight / 2;
  const barLen = pHeight * 0.27;
  const pWidth = barLen + radius;
  const strokeWidth = isCompact
    ? Math.max(1.8, Math.min(3.4, pHeight * 0.14))
    : Math.max(3.5, Math.min(11, pHeight * 0.056));

  // Frosted glass emblem dimensions proportional to the P mark
  const emblemW = Math.round(pHeight * 1.34);
  const emblemH = Math.round(pHeight * 1.48);

  const canvasW = fullScreen
    ? screenW
    : isCompact
      ? Math.ceil(pWidth + strokeWidth * 3.5)
      : Math.ceil(emblemW + tokens.spacing.lg * 2);
  const canvasH = fullScreen
    ? screenH
    : isCompact
      ? Math.ceil(pHeight + strokeWidth * 2.8)
      : Math.ceil(emblemH + pHeight * 0.55);

  const cx = canvasW / 2;
  const cy = fullScreen ? insetTop + safeH / 2 : canvasH / 2;

  const emblemX = cx - emblemW / 2;
  const emblemY = cy - emblemH / 2;

  const stemX = cx - pWidth / 2;
  const topY = cy - pHeight / 2;
  const bottomY = cy + pHeight / 2;
  const joinY = topY + bowlHeight;
  const arcCenterX = stemX + barLen;
  const arcCenterY = topY + radius;

  // Beam starts below the bottom edge of the screen (or inline container bottom)
  const entryY = fullScreen
    ? canvasH + strokeWidth * 4
    : isCompact
      ? canvasH
      : canvasH + strokeWidth * 2;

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

  // Subtle Prospectra top-right radar quadrant arcs bounded cleanly inside the frosted glass emblem
  const maxRadarTop = Math.max(radius * 1.1, arcCenterY - emblemY - tokens.spacing.md);
  const maxRadarRight = Math.max(radius * 1.1, emblemX + emblemW - arcCenterX - tokens.spacing.md);
  const radarOuterR = Math.min(radius * 1.44, maxRadarTop, maxRadarRight);
  const radarInnerR = radius * 0.66;

  const radarOuterArc = [
    `M ${arcCenterX.toFixed(2)} ${(arcCenterY - radarOuterR).toFixed(2)}`,
    `A ${radarOuterR.toFixed(2)} ${radarOuterR.toFixed(2)} 0 0 1 ${(arcCenterX + radarOuterR).toFixed(2)} ${arcCenterY.toFixed(2)}`,
  ].join(" ");

  const radarInnerArc = [
    `M ${arcCenterX.toFixed(2)} ${(arcCenterY - radarInnerR).toFixed(2)}`,
    `A ${radarInnerR.toFixed(2)} ${radarInnerR.toFixed(2)} 0 0 1 ${(arcCenterX + radarInnerR).toFixed(2)} ${arcCenterY.toFixed(2)}`,
  ].join(" ");

  return {
    canvasW,
    canvasH,
    cx,
    cy,
    pHeight,
    pWidth,
    strokeWidth,
    emblemW,
    emblemH,
    emblemX,
    emblemY,
    stemX,
    topY,
    bottomY,
    joinY,
    entryY,
    arcCenterX,
    arcCenterY,
    barLen,
    radius,
    radarOuterR,
    radarInnerR,
    radarOuterArc,
    radarInnerArc,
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
 * Matches Prospectra's warm copper-amber glassmorphic light & dark themes,
 * drawing the letter "P" with a rising copper-amber beam of light on the UI thread at 60fps.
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
  const insets = useSafeAreaInsets();
  const { width: screenW, height: screenH } = useWindowDimensions();
  const reducedMotion = Boolean(useReducedMotion());
  const rawUid = useId();
  const uid = useMemo(() => rawUid.replace(/[^a-zA-Z0-9_-]/g, ""), [rawUid]);
  const isCompact = !fullScreen && size !== undefined && size < 40;

  // Keeps the component mounted while finishing the current draw cycle + exit fade
  const [shouldRender, setShouldRender] = useState(isLoading);

  // Single shared progress value [0..1] synchronizing beam, glow layers, emblem pulse, and leading tip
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

  // Exact Prospectra theme tokens (Warm Copper-Amber Glassmorphism — zero hardcoded colors)
  const backgroundColor = colors.background;
  const coreColor = color ?? colors.primary;
  const deepCopperColor = color ?? colors.primaryDark;
  const amberGlowColor = color ?? colors.secondary;
  const specularTintColor = color ?? (isDark ? colors.cardText : colors.secondary);

  // Theme-calibrated glow intensities (atmospheric warm bloom in dark, refined copper aura in light)
  const outerGlowBaseOpacity = isDark ? 0.11 : 0.055;
  const midGlowBaseOpacity = isDark ? 0.17 : 0.105;
  const innerGlowBaseOpacity = isDark ? 0.26 : 0.165;
  const specularCoreOpacity = isDark ? 0.28 : 0.36;
  const auraPeakOpacity = isDark ? 0.95 : 0.68;

  // Unique SVG gradient IDs to prevent collisions during overlapping route transitions
  const gradIds = useMemo(
    () => ({
      ambientTop: `pAmbTop_${uid}`,
      ambientBottom: `pAmbBot_${uid}`,
      centerAura: `pAura_${uid}`,
      beamCore: `pBeamCore_${uid}`,
      beamGlow: `pBeamGlow_${uid}`,
      coreStroke: `pCoreStroke_${uid}`,
      tipHalo: `pTipHalo_${uid}`,
    }),
    [uid],
  );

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
    cx,
    cy,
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
    pHeight,
  } = geo;

  const coreBeamW = strokeWidth * 0.9;
  const glowBeamW = strokeWidth * 2.55;

  // Container fade style (handles smooth appearance and final exit fade)
  const containerAnimatedStyle = useAnimatedStyle(() => {
    "worklet";
    return {
      opacity: containerOpacity.value,
    };
  });

  // Cycle opacity wrapper (handles Phase 4 loop fade and reduced-motion pulse)
  const lightLayerAnimatedStyle = useAnimatedStyle(() => {
    "worklet";
    return {
      opacity: reducedMotion ? reducedPulse.value : cycleOpacity.value,
    };
  });

  // Subtle copper-amber border shimmer on the frosted glass emblem synchronized to P completion
  const emblemAccentBorderStyle = useAnimatedStyle(() => {
    "worklet";
    if (reducedMotion) {
      return {
        opacity: 0.45 + (reducedPulse.value - 0.72) * 1.1,
      };
    }
    const p = progress.value;
    let borderAlpha = 0.16;
    if (p > P1_END && p <= P2_END) {
      const t2 = (p - P1_END) / (P2_END - P1_END);
      borderAlpha = 0.16 + t2 * 0.56;
    } else if (p > P2_END) {
      const t3 = (p - P2_END) / (1 - P2_END);
      const pulse = Math.sin(t3 * Math.PI);
      borderAlpha = 0.72 + pulse * 0.22;
    }
    return {
      opacity: borderAlpha * cycleOpacity.value,
    };
  }, [reducedMotion]);

  // Soft warm radial aura centered behind the P inside the glass emblem
  const centerAuraProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return {
        r: pHeight * 0.62,
        fillOpacity: auraPeakOpacity * 0.65,
      };
    }
    const p = progress.value;
    let alpha = 0;
    let scale = 0.88;

    if (p <= P1_END) {
      const t1 = p / P1_END;
      const dist = t1 * (lEntry + lStem);
      const stemFrac = Math.max(0, (dist - lEntry) / Math.max(1, lStem));
      alpha = stemFrac * 0.35;
      scale = 0.88 + stemFrac * 0.08;
    } else if (p <= P2_END) {
      const t2 = (p - P1_END) / (P2_END - P1_END);
      alpha = 0.35 + t2 * 0.52;
      scale = 0.96 + t2 * 0.08;
    } else {
      const t3 = (p - P2_END) / (1 - P2_END);
      const pulse = Math.sin(t3 * Math.PI);
      alpha = 0.87 + pulse * 0.13;
      scale = 1.04 + pulse * 0.08;
    }

    return {
      r: pHeight * 0.62 * scale,
      fillOpacity: alpha * auraPeakOpacity,
    };
  }, [reducedMotion, lEntry, lStem, pHeight, auraPeakOpacity]);

  // Core P stroke (100% warm copper-amber metallic gradient)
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

  // Fine inner specular copper thread along the center of the core stroke
  const specularPathProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return { strokeDashoffset: 0, strokeOpacity: specularCoreOpacity };
    }
    const p = progress.value;
    let drawnP = 0;
    let boost = 1;
    if (p <= P1_END) {
      const t1 = p / P1_END;
      const dist = t1 * (lEntry + lStem);
      drawnP = Math.max(0, dist - lEntry);
    } else if (p <= P2_END) {
      const t2 = (p - P1_END) / (P2_END - P1_END);
      drawnP = lStem + t2 * (lTop + lArc + lBot);
    } else {
      drawnP = lP;
      const t3 = (p - P2_END) / (1 - P2_END);
      boost = 1 + Math.sin(t3 * Math.PI) * 0.12;
    }

    return {
      strokeDashoffset: Math.max(0, lP - drawnP),
      strokeOpacity: drawnP > 0.5 ? Math.min(0.5, specularCoreOpacity * boost) : 0,
    };
  }, [reducedMotion, lEntry, lStem, lTop, lArc, lBot, lP, specularCoreOpacity]);

  // Inner warm bloom layer (closest soft halo around core, pulses ~8% during hold)
  const innerGlowPathProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return {
        strokeDashoffset: 0,
        strokeWidth: strokeWidth * 1.44,
        strokeOpacity: innerGlowBaseOpacity,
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
      strokeWidth: strokeWidth * 1.44 * glowBoost,
      strokeOpacity:
        drawnP > 0.5 ? Math.min(0.36, innerGlowBaseOpacity * glowBoost) : 0,
    };
  }, [
    reducedMotion,
    lEntry,
    lStem,
    lTop,
    lArc,
    lBot,
    lP,
    strokeWidth,
    innerGlowBaseOpacity,
  ]);

  // Mid soft halo layer (smooth radial falloff in warm amber hue)
  const midGlowPathProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return {
        strokeDashoffset: 0,
        strokeWidth: strokeWidth * 2.15,
        strokeOpacity: midGlowBaseOpacity,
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
      strokeOpacity:
        drawnP > 0.5 ? Math.min(0.26, midGlowBaseOpacity * glowBoost) : 0,
    };
  }, [
    reducedMotion,
    lEntry,
    lStem,
    lTop,
    lArc,
    lBot,
    lP,
    strokeWidth,
    midGlowBaseOpacity,
  ]);

  // Outer atmospheric halo layer (wide subtle copper glow, pulses ~8% during hold)
  const outerGlowPathProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return {
        strokeDashoffset: 0,
        strokeWidth: strokeWidth * 3.35,
        strokeOpacity: outerGlowBaseOpacity,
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
      strokeWidth: strokeWidth * 3.35 * glowBoost,
      strokeOpacity:
        drawnP > 0.5 ? Math.min(0.18, outerGlowBaseOpacity * glowBoost) : 0,
    };
  }, [
    reducedMotion,
    lEntry,
    lStem,
    lTop,
    lArc,
    lBot,
    lP,
    strokeWidth,
    outerGlowBaseOpacity,
  ]);

  // Rising incoming beam core (uses non-zero-width Rect so vertical SVG LinearGradient renders cleanly on all platforms)
  const entryBeamCoreProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return { y: bottomY, height: 0, fillOpacity: 0 };
    }
    const p = progress.value;
    if (p >= P1_END) {
      return { y: bottomY, height: 0, fillOpacity: 0 };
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
      y: headY,
      height: remaining,
      fillOpacity: remaining > 1 ? fadeFactor * 0.95 : 0,
    };
  }, [reducedMotion, entryY, bottomY, lEntry, lStem, trailLen]);

  // Rising incoming beam soft outer glow
  const entryBeamGlowProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return { y: bottomY, height: 0, fillOpacity: 0 };
    }
    const p = progress.value;
    if (p >= P1_END) {
      return { y: bottomY, height: 0, fillOpacity: 0 };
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
      y: headY,
      height: remaining,
      fillOpacity: remaining > 1 ? fadeFactor * (isDark ? 0.34 : 0.22) : 0,
    };
  }, [reducedMotion, entryY, bottomY, lEntry, lStem, trailLen, isDark]);

  // Leading light tip (core circle) positioned analytically along the path in O(1)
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
      const t3 = (p - P2_END) / (1 - P2_END);
      tipX = stemX;
      tipY = joinY;
      opacity = Math.max(0, 1 - t3 * 3.2);
    }

    return {
      cx: tipX,
      cy: tipY,
      r: strokeWidth * 0.64,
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

  // Leading light tip inner warm glint (uses warm theme tint, never stark white)
  const tipInnerProps = useAnimatedProps(() => {
    "worklet";
    if (reducedMotion) {
      return { cx: stemX, cy: joinY, r: 0, fillOpacity: 0 };
    }
    const p = progress.value;
    let tipX = stemX;
    let tipY = entryY;
    let opacity = isDark ? 0.6 : 0.48;

    if (p <= P1_END) {
      const t1 = p / P1_END;
      const dist = t1 * (lEntry + lStem);
      tipX = stemX;
      tipY = entryY - dist;
      opacity = Math.min(isDark ? 0.6 : 0.48, t1 * 5);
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
    } else {
      const t3 = (p - P2_END) / (1 - P2_END);
      tipX = stemX;
      tipY = joinY;
      opacity = Math.max(0, (isDark ? 0.6 : 0.48) * (1 - t3 * 3.5));
    }

    return {
      cx: tipX,
      cy: tipY,
      r: strokeWidth * 0.28,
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
    isDark,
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
    const baseOpacity = isDark ? 0.44 : 0.3;
    let opacity = baseOpacity;
    let radiusBoost = 1;

    if (p <= P1_END) {
      const t1 = p / P1_END;
      const dist = t1 * (lEntry + lStem);
      tipX = stemX;
      tipY = entryY - dist;
      opacity = Math.min(baseOpacity, t1 * 3.2);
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
        radiusBoost = 1 + closeT * 0.26;
        opacity = baseOpacity + closeT * 0.14;
      }
    } else {
      const t3 = (p - P2_END) / (1 - P2_END);
      tipX = stemX;
      tipY = joinY;
      radiusBoost = 1.26 - t3 * 0.2;
      opacity = Math.max(0, (baseOpacity + 0.14) * (1 - t3 * 2.5));
    }

    return {
      cx: tipX,
      cy: tipY,
      r: strokeWidth * 2.45 * radiusBoost,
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
    isDark,
  ]);

  if (!shouldRender) {
    return null;
  }

  const showBrandLockup = fullScreen && geo.emblemY - insets.top >= 52;
  const brandTop = Math.max(
    insets.top + tokens.spacing.md,
    geo.emblemY - tokens.spacing.xl - tokens.spacing.xs,
  );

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
      {/* Signature Prospectra ambient copper-amber glass backdrop glows (full-screen mode) */}
      {fullScreen ? (
        <View pointerEvents="none" style={styles.ambientLayer}>
          <Svg
            width={geo.canvasW}
            height={geo.canvasH}
            viewBox={`0 0 ${geo.canvasW} ${geo.canvasH}`}
          >
            <Defs>
              <RadialGradient id={gradIds.ambientTop} cx="50%" cy="50%" r="50%">
                <Stop
                  offset="0%"
                  stopColor={coreColor}
                  stopOpacity={isDark ? "0.14" : "0.11"}
                />
                <Stop
                  offset="55%"
                  stopColor={coreColor}
                  stopOpacity={isDark ? "0.05" : "0.04"}
                />
                <Stop offset="100%" stopColor={coreColor} stopOpacity="0" />
              </RadialGradient>
              <RadialGradient
                id={gradIds.ambientBottom}
                cx="50%"
                cy="50%"
                r="50%"
              >
                <Stop
                  offset="0%"
                  stopColor={isDark ? deepCopperColor : amberGlowColor}
                  stopOpacity={isDark ? "0.13" : "0.10"}
                />
                <Stop
                  offset="55%"
                  stopColor={amberGlowColor}
                  stopOpacity={isDark ? "0.04" : "0.03"}
                />
                <Stop
                  offset="100%"
                  stopColor={amberGlowColor}
                  stopOpacity="0"
                />
              </RadialGradient>
            </Defs>
            <Circle
              cx={geo.canvasW - 10}
              cy={50}
              r={Math.max(210, geo.canvasW * 0.62)}
              fill={`url(#${gradIds.ambientTop})`}
            />
            <Circle
              cx={20}
              cy={geo.canvasH - 40}
              r={Math.max(230, geo.canvasW * 0.68)}
              fill={`url(#${gradIds.ambientBottom})`}
            />
          </Svg>
        </View>
      ) : null}

      <View style={[styles.stage, { width: geo.canvasW, height: geo.canvasH }]}>
        {/* Prospectra uppercase brand mark anchored cleanly above the glass emblem */}
        {showBrandLockup ? (
          <View
            pointerEvents="none"
            style={[styles.brandRow, { top: brandTop }]}
          >
            <View
              style={[styles.brandDot, { backgroundColor: colors.primary }]}
            />
            <Text style={[styles.brandMark, { color: colors.textSecondary }]}>
              PROSPECTRA
            </Text>
          </View>
        ) : null}

        {/* Frosted glassmorphic emblem stage & radar hairlines (omitted in compact icon mode) */}
        {!isCompact ? (
          <>
            <View
              pointerEvents="none"
              style={[
                styles.emblemCard,
                {
                  left: geo.emblemX,
                  top: geo.emblemY,
                  width: geo.emblemW,
                  height: geo.emblemH,
                  backgroundColor: colors.surface,
                  borderColor: colors.border,
                  shadowColor: colors.shadow,
                },
              ]}
            >
              {/* Top glass specular sheen bar (matches CardFront / CardBack) */}
              <View
                style={[
                  styles.glassSheenBar,
                  {
                    backgroundColor: isDark
                      ? colors.cardDivider
                      : colors.primaryBorder,
                    opacity: isDark ? 0.9 : 0.42,
                  },
                ]}
              />

              {/* Animated warm copper-amber accent rim synced with the P draw cycle */}
              <Animated.View
                style={[
                  styles.emblemAccentBorder,
                  { borderColor: colors.primaryBorder },
                  emblemAccentBorderStyle,
                ]}
              />
            </View>

            {/* Grounded architectural layer: Prospectra radar arcs & subtle etched P groove */}
            <View pointerEvents="none" style={styles.svgOverlay}>
              <Svg
                width={geo.canvasW}
                height={geo.canvasH}
                viewBox={`0 0 ${geo.canvasW} ${geo.canvasH}`}
              >
                {/* Delicate top-right radar quadrant arcs echoing Prospectra's brand icon */}
                <Path
                  d={geo.radarOuterArc}
                  fill="none"
                  stroke={colors.primaryBorder}
                  strokeWidth={1}
                  strokeOpacity={isDark ? 0.24 : 0.22}
                />
                <Path
                  d={geo.radarInnerArc}
                  fill="none"
                  stroke={colors.border}
                  strokeWidth={1}
                  strokeOpacity={isDark ? 0.45 : 0.55}
                />
                <Line
                  x1={geo.arcCenterX}
                  y1={geo.arcCenterY - geo.radarOuterR}
                  x2={geo.arcCenterX}
                  y2={geo.arcCenterY + geo.radius * 0.42}
                  stroke={colors.border}
                  strokeWidth={0.85}
                  strokeOpacity={isDark ? 0.32 : 0.4}
                />
                <Line
                  x1={geo.arcCenterX - geo.radius * 0.42}
                  y1={geo.arcCenterY}
                  x2={geo.arcCenterX + geo.radarOuterR}
                  y2={geo.arcCenterY}
                  stroke={colors.border}
                  strokeWidth={0.85}
                  strokeOpacity={isDark ? 0.32 : 0.4}
                />

                {/* Subtle recessed ghost track of the letter P */}
                <Path
                  d={geo.pPath}
                  fill="none"
                  stroke={isDark ? colors.borderSubtle : colors.border}
                  strokeWidth={strokeWidth}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeOpacity={isDark ? 0.85 : 0.36}
                />
              </Svg>
            </View>
          </>
        ) : null}

        {/* Animated copper-amber light layer: aura, rising beam, layered glow, core P, leading spark */}
        <Animated.View
          pointerEvents="none"
          style={[styles.svgOverlay, lightLayerAnimatedStyle]}
        >
          <Svg
            width={geo.canvasW}
            height={geo.canvasH}
            viewBox={`0 0 ${geo.canvasW} ${geo.canvasH}`}
          >
            <Defs>
              {/* Soft warm ambient aura behind the centered P */}
              <RadialGradient id={gradIds.centerAura} cx="50%" cy="50%" r="50%">
                <Stop
                  offset="0%"
                  stopColor={isDark ? coreColor : amberGlowColor}
                  stopOpacity={isDark ? "0.22" : "0.14"}
                />
                <Stop
                  offset="52%"
                  stopColor={deepCopperColor}
                  stopOpacity={isDark ? "0.08" : "0.05"}
                />
                <Stop offset="100%" stopColor={coreColor} stopOpacity="0" />
              </RadialGradient>

              {/* Vertical fading trail gradients for the rising beam (used on non-zero-width Rects) */}
              <LinearGradient
                id={gradIds.beamCore}
                x1="0%"
                y1="100%"
                x2="0%"
                y2="0%"
              >
                <Stop offset="0%" stopColor={deepCopperColor} stopOpacity="0" />
                <Stop
                  offset="52%"
                  stopColor={amberGlowColor}
                  stopOpacity={isDark ? "0.55" : "0.48"}
                />
                <Stop offset="100%" stopColor={coreColor} stopOpacity="1" />
              </LinearGradient>

              <LinearGradient
                id={gradIds.beamGlow}
                x1="0%"
                y1="100%"
                x2="0%"
                y2="0%"
              >
                <Stop offset="0%" stopColor={amberGlowColor} stopOpacity="0" />
                <Stop
                  offset="58%"
                  stopColor={amberGlowColor}
                  stopOpacity="0.45"
                />
                <Stop offset="100%" stopColor={coreColor} stopOpacity="0.9" />
              </LinearGradient>

              {/* Warm copper-amber metallic gradient along the P letter */}
              <LinearGradient
                id={gradIds.coreStroke}
                gradientUnits="userSpaceOnUse"
                x1={geo.stemX}
                y1={geo.bottomY}
                x2={geo.stemX + geo.pWidth}
                y2={geo.topY}
              >
                <Stop offset="0%" stopColor={deepCopperColor} stopOpacity="1" />
                <Stop
                  offset={isDark ? "48%" : "68%"}
                  stopColor={coreColor}
                  stopOpacity="1"
                />
                <Stop offset="100%" stopColor={amberGlowColor} stopOpacity="1" />
              </LinearGradient>

              {/* Radial soft halo for the leading light tip (warm copper-amber hue only) */}
              <RadialGradient id={gradIds.tipHalo} cx="50%" cy="50%" r="50%">
                <Stop
                  offset="0%"
                  stopColor={coreColor}
                  stopOpacity={isDark ? "0.82" : "0.62"}
                />
                <Stop
                  offset="46%"
                  stopColor={amberGlowColor}
                  stopOpacity={isDark ? "0.34" : "0.24"}
                />
                <Stop offset="100%" stopColor={amberGlowColor} stopOpacity="0" />
              </RadialGradient>
            </Defs>

            {/* Centered warm radial aura swelling gently with P completion */}
            <AnimatedCircle
              cx={cx}
              cy={cy}
              fill={`url(#${gradIds.centerAura})`}
              animatedProps={centerAuraProps}
            />

            {/* Incoming rising light beam (soft outer halo + crisp core) from bottom edge into stem */}
            <AnimatedRect
              x={stemX - glowBeamW / 2}
              width={glowBeamW}
              rx={glowBeamW / 2}
              ry={glowBeamW / 2}
              fill={`url(#${gradIds.beamGlow})`}
              animatedProps={entryBeamGlowProps}
            />
            <AnimatedRect
              x={stemX - coreBeamW / 2}
              width={coreBeamW}
              rx={coreBeamW / 2}
              ry={coreBeamW / 2}
              fill={`url(#${gradIds.beamCore})`}
              animatedProps={entryBeamCoreProps}
            />

            {/* Smoothly graduated copper-amber glow layers underneath the continuous P path */}
            <AnimatedPath
              d={geo.pPath}
              fill="none"
              stroke={isDark ? deepCopperColor : amberGlowColor}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray={geo.lP}
              animatedProps={outerGlowPathProps}
            />
            <AnimatedPath
              d={geo.pPath}
              fill="none"
              stroke={amberGlowColor}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray={geo.lP}
              animatedProps={midGlowPathProps}
            />
            <AnimatedPath
              d={geo.pPath}
              fill="none"
              stroke={coreColor}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray={geo.lP}
              animatedProps={innerGlowPathProps}
            />

            {/* Core crisp "P" light stroke (100% theme warm copper-amber gradient) */}
            <AnimatedPath
              d={geo.pPath}
              fill="none"
              stroke={`url(#${gradIds.coreStroke})`}
              strokeWidth={strokeWidth}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray={geo.lP}
              animatedProps={corePathProps}
            />

            {/* Fine inner specular copper thread for refined brushed-metal depth */}
            <AnimatedPath
              d={geo.pPath}
              fill="none"
              stroke={specularTintColor}
              strokeWidth={Math.max(1.2, strokeWidth * 0.24)}
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeDasharray={geo.lP}
              animatedProps={specularPathProps}
            />

            {/* Leading glowing light tip (radial halo + copper core + warm inner spark) */}
            <AnimatedCircle
              fill={`url(#${gradIds.tipHalo})`}
              animatedProps={tipHaloProps}
            />
            <AnimatedCircle fill={coreColor} animatedProps={tipCoreProps} />
            <AnimatedCircle
              fill={specularTintColor}
              animatedProps={tipInnerProps}
            />
          </Svg>
        </Animated.View>
      </View>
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
    overflow: "hidden",
  },
  inlineContainer: {
    alignItems: "center",
    justifyContent: "center",
  },
  ambientLayer: {
    ...StyleSheet.absoluteFill,
    overflow: "hidden",
  },
  stage: {
    position: "relative",
    alignItems: "center",
    justifyContent: "center",
  },
  brandRow: {
    position: "absolute",
    left: 0,
    right: 0,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: tokens.spacing.sm,
  },
  brandDot: {
    width: 7,
    height: 7,
    borderRadius: tokens.radius.full,
  },
  brandMark: {
    fontFamily: "DMSansSemiBold",
    fontSize: tokens.fontSize.xs,
    letterSpacing: 2.8,
    lineHeight: 16,
  },
  emblemCard: {
    position: "absolute",
    borderRadius: tokens.radius.card,
    borderWidth: 1,
    overflow: "hidden",
    ...tokens.shadow.md,
  },
  glassSheenBar: {
    position: "absolute",
    top: 0,
    left: tokens.spacing.lg,
    right: tokens.spacing.lg,
    height: 1,
    borderRadius: tokens.radius.full,
  },
  emblemAccentBorder: {
    ...StyleSheet.absoluteFill,
    borderRadius: tokens.radius.card,
    borderWidth: 1,
  },
  svgOverlay: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
  },
});
