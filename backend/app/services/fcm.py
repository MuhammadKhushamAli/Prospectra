"""Firebase Cloud Messaging (FCM HTTP v1) push notification service for job webhook events."""

from __future__ import annotations

import json
import logging
import os
import time
from typing import Any

import httpx
import jwt

from app.services.supabase import get_supabase_client
from app.utils.constants.db_tables import (
    COMPANIES_TABLE,
    EMAILS_TABLE,
    USER_FCM_TOKENS_TABLE,
)

logger = logging.getLogger(__name__)

FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging"
GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token"
FCM_CHANNEL_ID = "prospectra-jobs"
_ORG_WIDE_FCM_TASKS = frozenset({"org_verification_check"})

_cached_access_token: str | None = None
_cached_token_expires_at: float = 0.0


def _load_firebase_service_account() -> dict[str, Any] | None:
    """Load Firebase Service Account JSON from FIREBASE_SERVICE_ACCOUNT_JSON (or GOOGLE_APPLICATION_CREDENTIALS)."""
    raw = (
        os.getenv("FIREBASE_SERVICE_ACCOUNT_JSON", "").strip()
        or os.getenv("GOOGLE_APPLICATION_CREDENTIALS", "").strip()
    )
    if not raw:
        return None
    if raw.startswith("{"):
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else None
        except Exception as exc:
            logger.warning("[FCM] Invalid FIREBASE_SERVICE_ACCOUNT_JSON: %s", exc)
            return None
    if os.path.isfile(raw):
        try:
            with open(raw, "r", encoding="utf-8") as fh:
                parsed = json.load(fh)
            return parsed if isinstance(parsed, dict) else None
        except Exception as exc:
            logger.warning("[FCM] Failed reading Firebase service account file '%s': %s", raw, exc)
    return None


async def _get_fcm_access_token(
    client: httpx.AsyncClient,
    sa_info: dict[str, Any],
) -> str | None:
    """Mint and cache an OAuth2 access token for FCM HTTP v1 using Service Account JWT."""
    global _cached_access_token, _cached_token_expires_at
    now = time.time()
    if _cached_access_token and now < (_cached_token_expires_at - 60.0):
        return _cached_access_token

    client_email = str(sa_info.get("client_email") or "").strip()
    private_key = str(sa_info.get("private_key") or "").strip()
    token_uri = str(sa_info.get("token_uri") or GOOGLE_OAUTH_TOKEN_URL).strip()
    if not client_email or not private_key:
        logger.warning("[FCM] Service account JSON missing client_email or private_key.")
        return None

    iat = int(now)
    claims = {
        "iss": client_email,
        "scope": FCM_SCOPE,
        "aud": token_uri,
        "iat": iat,
        "exp": iat + 3600,
    }
    assertion = jwt.encode(claims, private_key, algorithm="RS256")
    resp = await client.post(
        token_uri,
        data={
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": assertion,
        },
    )
    if resp.status_code != 200:
        logger.warning("[FCM] OAuth2 token exchange failed (%s): %s", resp.status_code, resp.text[:240])
        return None

    data = resp.json()
    token = str(data.get("access_token") or "").strip()
    expires_in = int(data.get("expires_in") or 3600)
    if token:
        _cached_access_token = token
        _cached_token_expires_at = now + expires_in
    return token or None


def format_webhook_fcm_notification(payload: dict[str, Any]) -> tuple[str, str] | None:
    """Map a job webhook payload to a user-facing FCM notification (title, body), or None to skip."""
    task_name = str(payload.get("task_name") or "").strip()
    status = str(payload.get("status") or "").strip().lower()
    message = str(payload.get("message") or "").strip()

    if not task_name or status == "started":
        return None

    is_failure = status in {"failed", "not_done", "cancelled", "timeout", "error"}

    if task_name == "search_companies_arq_task":
        if status == "done":
            return (
                "Company Search Completed",
                message or "Discovered companies are ready for review.",
            )
        if is_failure:
            return (
                "Company Search Failed",
                message or "Company search failed. Please try again.",
            )

    if task_name == "write_email_arq_task":
        if status == "done":
            return (
                "Email Draft Ready",
                message or "Outreach email draft generated and ready for review.",
            )
        if is_failure:
            return (
                "Email Generation Failed",
                message or "Outreach email generation failed.",
            )

    if task_name == "send_email_arq_task":
        if status == "done":
            return (
                "Outreach Email Sent",
                message or "Your outreach email has been sent.",
            )
        if is_failure:
            return (
                "Failed to Send Email",
                message or "Could not send outreach email.",
            )

    if task_name == "email_reply_detected" or (
        task_name == "check_email_replies_arq_task" and (payload.get("reply_count") or 0) > 0
    ):
        reply_from = str(payload.get("reply_from") or "").strip()
        reply_subject = str(payload.get("reply_subject") or "").strip()
        default_body = (
            f"Reply from {reply_from}: {reply_subject}"
            if reply_from and reply_subject
            else (message or "A prospect replied to your outreach email.")
        )
        return ("New Prospect Reply", message or default_body)

    if task_name == "org_verification_check" and is_failure:
        return (
            "Organization Verification Required",
            message or "Domain DNS or sender email verification failed.",
        )

    return None


def _serialize_fcm_data(payload: dict[str, Any]) -> dict[str, str]:
    """FCM `data` values must all be strings."""
    out: dict[str, str] = {}
    for key in (
        "job_id",
        "task_name",
        "org_id",
        "user_id",
        "company_id",
        "email_id",
        "status",
        "verification_code",
        "message",
    ):
        val = payload.get(key)
        if val is not None and str(val).strip() != "":
            out[key] = str(val)
    return out


async def _delete_stale_fcm_tokens(supabase: Any, stale_tokens: list[str]) -> None:
    if not stale_tokens:
        return
    try:
        for tok in stale_tokens:
            await supabase.table(USER_FCM_TOKENS_TABLE).delete().eq("fcm_token", tok).execute()
    except Exception as exc:
        logger.warning("[FCM] Failed deleting stale token(s): %s", exc)


async def _resolve_target_user_id(
    supabase: Any,
    payload: dict[str, Any],
) -> str | None:
    """Resolve the owning user_id for a webhook payload (from payload, emails, or companies)."""
    explicit = str(payload.get("user_id") or "").strip()
    if explicit:
        return explicit

    email_id = str(payload.get("email_id") or "").strip()
    if email_id:
        try:
            em_res = await (
                supabase.table(EMAILS_TABLE)
                .select("sent_by_user_id")
                .eq("id", email_id)
                .limit(1)
                .execute()
            )
            if em_res and em_res.data and em_res.data[0].get("sent_by_user_id"):
                return str(em_res.data[0]["sent_by_user_id"]).strip()
        except Exception:
            pass

    company_id = str(payload.get("company_id") or "").strip()
    if company_id:
        try:
            comp_res = await (
                supabase.table(COMPANIES_TABLE)
                .select("discovered_by_user_id")
                .eq("id", company_id)
                .limit(1)
                .execute()
            )
            if comp_res and comp_res.data and comp_res.data[0].get("discovered_by_user_id"):
                return str(comp_res.data[0]["discovered_by_user_id"]).strip()
        except Exception:
            pass

    return None


async def send_fcm_for_webhook_payload(payload: dict[str, Any]) -> int:
    """Send FCM HTTP v1 push notifications strictly to the target user's registered devices."""
    formatted = format_webhook_fcm_notification(payload)
    if not formatted:
        return 0

    sa_info = _load_firebase_service_account()
    if not sa_info:
        return 0

    project_id = (
        os.getenv("FIREBASE_PROJECT_ID", "").strip()
        or str(sa_info.get("project_id") or "").strip()
    )
    if not project_id:
        logger.warning("[FCM] Missing FIREBASE_PROJECT_ID and service account project_id.")
        return 0

    org_id = str(payload.get("org_id") or "").strip()
    if not org_id:
        return 0

    task_name = str(payload.get("task_name") or "").strip()

    try:
        supabase = await get_supabase_client()
        target_user_id = await _resolve_target_user_id(supabase, payload)

        # Never leak user-specific notifications to other org members when user_id cannot be resolved
        if not target_user_id and task_name not in _ORG_WIDE_FCM_TASKS:
            logger.debug(
                "[FCM] Skipping notification for task=%s (no target user_id resolved).",
                task_name,
            )
            return 0

        query = (
            supabase.table(USER_FCM_TOKENS_TABLE)
            .select("fcm_token")
            .eq("org_id", org_id)
        )
        if target_user_id and task_name not in _ORG_WIDE_FCM_TASKS:
            query = query.eq("user_id", target_user_id)

        res = await query.execute()
        tokens = list({str(r["fcm_token"]).strip() for r in (res.data or []) if r.get("fcm_token")})
        if not tokens:
            return 0

        title, body = formatted
        data_map = _serialize_fcm_data(payload)
        fcm_url = f"https://fcm.googleapis.com/v1/projects/{project_id}/messages:send"

        sent_count = 0
        stale_tokens: list[str] = []

        async with httpx.AsyncClient(timeout=10.0) as client:
            access_token = await _get_fcm_access_token(client, sa_info)
            if not access_token:
                return 0

            headers = {
                "Authorization": f"Bearer {access_token}",
                "Content-Type": "application/json",
            }
            for device_token in tokens:
                msg_body = {
                    "message": {
                        "token": device_token,
                        "notification": {
                            "title": title,
                            "body": body,
                        },
                        "data": data_map,
                        "android": {
                            "priority": "HIGH",
                            "notification": {
                                "channel_id": FCM_CHANNEL_ID,
                                "sound": "default",
                            },
                        },
                    }
                }
                resp = await client.post(fcm_url, json=msg_body, headers=headers)
                if resp.status_code == 200:
                    sent_count += 1
                else:
                    err_text = resp.text[:300]
                    if resp.status_code == 404 or "UNREGISTERED" in err_text or "registration-token-not-registered" in err_text:
                        stale_tokens.append(device_token)
                    else:
                        logger.warning("[FCM] Delivery error (%s): %s", resp.status_code, err_text)

        if stale_tokens:
            await _delete_stale_fcm_tokens(supabase, stale_tokens)

        logger.info(
            "[FCM] Sent %d/%d push notification(s) for task=%s status=%s org_id=%s",
            sent_count,
            len(tokens),
            payload.get("task_name"),
            payload.get("status"),
            org_id,
        )
        return sent_count
    except Exception as exc:
        logger.warning("[FCM] Push dispatch error: %s", exc)
        return 0


__all__ = [
    "FCM_CHANNEL_ID",
    "format_webhook_fcm_notification",
    "send_fcm_for_webhook_payload",
]
