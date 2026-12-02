import axios from "axios";
import { Platform } from "react-native";
import * as Notifications from "expo-notifications";

import { getSupabaseClient } from "../config/supabaseClient";
import { backendApiPath } from "../constants/api";
import type { JobWebhookEvent } from "../types/prospecting";

const ANDROID_CHANNEL_ID = "prospectra-jobs";
let registeredFcmToken: string | null = null;
let registeredFcmOrgId: string | null = null;

// Ensure local mobile OS notifications display as system heads-up banners even when the app is open
if (Platform.OS !== "web") {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
}

let permissionsInitialized = false;

export async function ensureMobileNotificationPermissions(): Promise<boolean> {
  if (Platform.OS === "web") {
    if (typeof window !== "undefined" && "Notification" in window) {
      if (window.Notification.permission === "granted") return true;
      if (window.Notification.permission !== "denied") {
        const perm = await window.Notification.requestPermission();
        return perm === "granted";
      }
    }
    return false;
  }

  try {
    if (Platform.OS === "android") {
      await Notifications.setNotificationChannelAsync(ANDROID_CHANNEL_ID, {
        name: "Prospectra Background Jobs",
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 200, 150, 200],
        enableVibrate: true,
        sound: "default",
      });
    }

    const { status: existingStatus } = await Notifications.getPermissionsAsync();
    let finalStatus = existingStatus;

    if (existingStatus !== "granted" && !permissionsInitialized) {
      permissionsInitialized = true;
      const { status } = await Notifications.requestPermissionsAsync();
      finalStatus = status;
    }

    return finalStatus === "granted";
  } catch {
    return false;
  }
}

/**
 * Register this device's native FCM push token with the Prospectra backend
 * so job & verification notifications arrive natively via Firebase Cloud Messaging.
 */
export async function registerDeviceFcmToken(
  orgId: string | null | undefined,
): Promise<string | null> {
  if (Platform.OS === "web" || !orgId) return null;

  try {
    const granted = await ensureMobileNotificationPermissions();
    if (!granted) return null;

    const pushTokenResult = await Notifications.getDevicePushTokenAsync();
    const fcmToken = String(pushTokenResult?.data || "").trim();
    if (!fcmToken) return null;

    if (registeredFcmToken === fcmToken && registeredFcmOrgId === orgId) {
      return fcmToken;
    }

    const baseURL = process.env.EXPO_PUBLIC_BACKEND_URL?.trim().replace(/\/+$/, "");
    if (!baseURL) return null;

    const { data: sessionData } = await getSupabaseClient().auth.getSession();
    const accessToken = sessionData?.session?.access_token;
    if (!accessToken) return null;

    await axios.post(`${baseURL}${backendApiPath.registerFcmToken}`, {
      token: accessToken,
      org_id: orgId,
      fcm_token: fcmToken,
      platform: Platform.OS,
    });

    registeredFcmToken = fcmToken;
    registeredFcmOrgId = orgId;
    return fcmToken;
  } catch {
    return null;
  }
}

/**
 * Unregister this device's FCM token on sign-out.
 */
export async function unregisterDeviceFcmToken(
  orgId: string | null | undefined,
): Promise<void> {
  const tokenToRemove = registeredFcmToken;
  const targetOrg = orgId || registeredFcmOrgId;
  registeredFcmToken = null;
  registeredFcmOrgId = null;

  if (Platform.OS === "web" || !tokenToRemove || !targetOrg) return;

  try {
    const baseURL = process.env.EXPO_PUBLIC_BACKEND_URL?.trim().replace(/\/+$/, "");
    if (!baseURL) return;

    const { data: sessionData } = await getSupabaseClient().auth.getSession();
    const accessToken = sessionData?.session?.access_token;
    if (!accessToken) return;

    await axios.post(`${baseURL}${backendApiPath.unregisterFcmToken}`, {
      token: accessToken,
      org_id: targetOrg,
      fcm_token: tokenToRemove,
    });
  } catch {
    // Non-fatal on logout
  }
}

/**
 * Triggers a local notification fallback (used on Web, or on native only if FCM
 * token registration has not succeeded so native devices never receive duplicates).
 */
export async function sendMobileJobNotification(
  title: string,
  body: string,
): Promise<void> {
  if (Platform.OS !== "web" && registeredFcmToken) {
    return;
  }

  const granted = await ensureMobileNotificationPermissions();
  if (!granted) return;

  if (Platform.OS === "web") {
    if (typeof window !== "undefined" && "Notification" in window) {
      new window.Notification(title, { body });
    }
    return;
  }

  try {
    await Notifications.scheduleNotificationAsync({
      content: {
        title,
        body,
        sound: "default",
        ...(Platform.OS === "android" ? { channelId: ANDROID_CHANNEL_ID } : {}),
      },
      trigger: null, // Immediate local mobile notification
    });
  } catch (err) {
    console.warn("Could not schedule mobile notification:", err);
  }
}

/**
 * Subscribes to real-time job webhook events ('started', 'done', 'failed') pushed from the
 * backend for an organization without any HTTP polling or Google Play Services dependency.
 */
export function subscribeToJobWebhooks(
  orgId: string | null | undefined,
  onWebhookEvent: (event: JobWebhookEvent) => void,
  onReconnect?: () => void,
): () => void {
  const baseURL = process.env.EXPO_PUBLIC_BACKEND_URL;
  if (!baseURL || !orgId) {
    return () => {};
  }

  const wsBaseURL = baseURL
    .trim()
    .replace(/\/+$/, "")
    .replace(/^http:\/\//i, "ws://")
    .replace(/^https:\/\//i, "wss://");

  const wsUrl = `${wsBaseURL}${backendApiPath.jobWebhookStream}/${encodeURIComponent(orgId)}`;

  let ws: WebSocket | null = null;
  let isClosedIntentionally = false;
  let hasConnectedOnce = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const clearPing = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const connect = () => {
    if (isClosedIntentionally) return;
    clearPing();
    try {
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        // Keep connection alive through mobile NAT / reverse proxies during long-running jobs
        clearPing();
        pingTimer = setInterval(() => {
          try {
            if (ws && ws.readyState === WebSocket.OPEN) {
              ws.send("ping");
            }
          } catch {
            // Ignore transient send error; onclose handles reconnect
          }
        }, 25000);

        if (hasConnectedOnce) {
          onReconnect?.();
        }
        hasConnectedOnce = true;
      };

      ws.onmessage = (messageEvent) => {
        try {
          const data = JSON.parse(String(messageEvent.data)) as JobWebhookEvent;
          if (data && data.status && data.task_name) {
            onWebhookEvent(data);
          }
        } catch {
          // Ignore malformed frames
        }
      };

      ws.onclose = () => {
        clearPing();
        if (!isClosedIntentionally) {
          reconnectTimer = setTimeout(connect, 3000);
        }
      };

      ws.onerror = () => {
        // Error will be followed by onclose which schedules reconnect
      };
    } catch {
      clearPing();
      if (!isClosedIntentionally) {
        reconnectTimer = setTimeout(connect, 3000);
      }
    }
  };

  connect();

  return () => {
    isClosedIntentionally = true;
    clearPing();
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore close error
      }
      ws = null;
    }
  };
}
