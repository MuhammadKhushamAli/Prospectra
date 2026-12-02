"""Lightweight async client for the Google Postmaster Tools REST API."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
import json
import logging
import os
import time
from typing import Any

import httpx
import jwt

logger = logging.getLogger(__name__)

POSTMASTER_SCOPE = "https://www.googleapis.com/auth/postmaster.readonly"
GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token"
POSTMASTER_BASE_URL = "https://gmailpostmastertools.googleapis.com/v1beta1"


@dataclass(slots=True)
class PostmasterTrafficSnapshot:
    """Latest Gmail Postmaster traffic & reputation telemetry for a sender domain."""

    available: bool
    source: str  # "google_postmaster" | "unconfigured" | "no_traffic_data" | "error"
    domain: str
    traffic_date: str | None = None
    domain_reputation: str | None = None
    user_reported_spam_ratio: float | None = None
    spf_success_ratio: float | None = None
    dkim_success_ratio: float | None = None
    dmarc_success_ratio: float | None = None
    delivery_errors: list[dict[str, Any]] = field(default_factory=list)
    reason: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _load_service_account_dict() -> dict[str, Any] | None:
    """Load service account credentials JSON from env var string or file path."""
    raw = os.getenv("GOOGLE_POSTMASTER_SERVICE_ACCOUNT_JSON", "").strip()
    if not raw:
        return None
    if raw.startswith("{"):
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else None
        except Exception as exc:
            logger.warning("[POSTMASTER] Invalid GOOGLE_POSTMASTER_SERVICE_ACCOUNT_JSON: %s", exc)
            return None
    if os.path.isfile(raw):
        try:
            with open(raw, "r", encoding="utf-8") as fh:
                parsed = json.load(fh)
            return parsed if isinstance(parsed, dict) else None
        except Exception as exc:
            logger.warning("[POSTMASTER] Failed reading service account file '%s': %s", raw, exc)
    return None


async def _exchange_refresh_token(
    client: httpx.AsyncClient,
    client_id: str,
    client_secret: str,
    refresh_token: str,
) -> str | None:
    resp = await client.post(
        GOOGLE_OAUTH_TOKEN_URL,
        data={
            "client_id": client_id,
            "client_secret": client_secret,
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        },
    )
    if resp.status_code != 200:
        logger.warning("[POSTMASTER] OAuth2 refresh-token exchange failed (%s): %s", resp.status_code, resp.text[:240])
        return None
    return str(resp.json().get("access_token") or "").strip() or None


async def _exchange_service_account_jwt(
    client: httpx.AsyncClient,
    sa_info: dict[str, Any],
) -> str | None:
    client_email = str(sa_info.get("client_email") or "").strip()
    private_key = str(sa_info.get("private_key") or "").strip()
    token_uri = str(sa_info.get("token_uri") or GOOGLE_OAUTH_TOKEN_URL).strip()
    if not client_email or not private_key:
        logger.warning("[POSTMASTER] Service account JSON missing client_email or private_key.")
        return None

    now = int(time.time())
    claims: dict[str, Any] = {
        "iss": client_email,
        "scope": POSTMASTER_SCOPE,
        "aud": token_uri,
        "iat": now,
        "exp": now + 3600,
    }
    subject = os.getenv("GOOGLE_POSTMASTER_IMPERSONATE_EMAIL", "").strip()
    if subject:
        claims["sub"] = subject

    assertion = jwt.encode(claims, private_key, algorithm="RS256")
    resp = await client.post(
        token_uri,
        data={
            "grant_type": "urn:ietf:params:oauth:grant-type:jwt-bearer",
            "assertion": assertion,
        },
    )
    if resp.status_code != 200:
        logger.warning("[POSTMASTER] Service account JWT exchange failed (%s): %s", resp.status_code, resp.text[:240])
        return None
    return str(resp.json().get("access_token") or "").strip() or None


async def _resolve_postmaster_access_token(client: httpx.AsyncClient) -> tuple[str | None, str | None]:
    """Resolve an OAuth2 access token from configured Google Postmaster env credentials."""
    direct_token = os.getenv("GOOGLE_POSTMASTER_ACCESS_TOKEN", "").strip()
    if direct_token:
        return direct_token, None

    client_id = os.getenv("GOOGLE_POSTMASTER_CLIENT_ID", "").strip()
    client_secret = os.getenv("GOOGLE_POSTMASTER_CLIENT_SECRET", "").strip()
    refresh_token = os.getenv("GOOGLE_POSTMASTER_REFRESH_TOKEN", "").strip()
    if client_id and client_secret and refresh_token:
        tok = await _exchange_refresh_token(client, client_id, client_secret, refresh_token)
        if tok:
            return tok, None
        return None, "Failed exchanging Google Postmaster OAuth2 refresh token."

    sa_info = _load_service_account_dict()
    if sa_info:
        tok = await _exchange_service_account_jwt(client, sa_info)
        if tok:
            return tok, None
        return None, "Failed exchanging Google Postmaster service account assertion."

    return None, "Google Postmaster credentials are not configured in environment."


def _optional_float(value: Any) -> float | None:
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _parse_traffic_date(stat_name: str | None) -> str | None:
    if not stat_name:
        return None
    leaf = str(stat_name).rstrip("/").rsplit("/", 1)[-1]
    if len(leaf) == 8 and leaf.isdigit():
        return f"{leaf[0:4]}-{leaf[4:6]}-{leaf[6:8]}"
    return leaf or None


async def fetch_postmaster_domain_traffic(domain: str) -> PostmasterTrafficSnapshot:
    """Query Google Postmaster Tools `trafficStats` for `domain` and return the newest telemetry."""
    clean_domain = (domain or "").strip().lower()
    if not clean_domain:
        return PostmasterTrafficSnapshot(
            available=False,
            source="error",
            domain=clean_domain,
            reason="Domain name is empty.",
        )

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            token, auth_err = await _resolve_postmaster_access_token(client)
            if not token:
                source = "error" if auth_err and "not configured" not in auth_err.lower() else "unconfigured"
                return PostmasterTrafficSnapshot(
                    available=False,
                    source=source,
                    domain=clean_domain,
                    reason=auth_err,
                )

            url = f"{POSTMASTER_BASE_URL}/domains/{clean_domain}/trafficStats"
            resp = await client.get(
                url,
                params={"pageSize": 7},
                headers={"Authorization": f"Bearer {token}"},
            )

            if resp.status_code == 404:
                return PostmasterTrafficSnapshot(
                    available=False,
                    source="no_traffic_data",
                    domain=clean_domain,
                    reason="Domain is not registered or has no Gmail traffic data in Google Postmaster yet.",
                )

            if resp.status_code >= 400:
                logger.warning(
                    "[POSTMASTER] trafficStats HTTP %s for %s: %s",
                    resp.status_code,
                    clean_domain,
                    resp.text[:240],
                )
                return PostmasterTrafficSnapshot(
                    available=False,
                    source="error",
                    domain=clean_domain,
                    reason=f"Google Postmaster API returned HTTP {resp.status_code}.",
                )

            body = resp.json() if resp.content else {}
            stats_list = body.get("trafficStats") or []
            if not isinstance(stats_list, list) or not stats_list:
                return PostmasterTrafficSnapshot(
                    available=False,
                    source="no_traffic_data",
                    domain=clean_domain,
                    reason="Google Postmaster returned no trafficStats yet (domain below Gmail daily threshold).",
                )

            # Select newest traffic stat by resource name date suffix (.../trafficStats/YYYYMMDD)
            latest = max(
                (item for item in stats_list if isinstance(item, dict)),
                key=lambda item: str(item.get("name") or ""),
                default=None,
            )
            if not latest:
                return PostmasterTrafficSnapshot(
                    available=False,
                    source="no_traffic_data",
                    domain=clean_domain,
                    reason="No valid trafficStats entries found.",
                )

            raw_rep = str(latest.get("domainReputation") or "").strip().upper()
            if raw_rep == "REPUTATION_CATEGORY_UNSPECIFIED" or not raw_rep:
                return PostmasterTrafficSnapshot(
                    available=False,
                    source="no_traffic_data",
                    domain=clean_domain,
                    traffic_date=_parse_traffic_date(latest.get("name")),
                    domain_reputation=raw_rep or None,
                    user_reported_spam_ratio=_optional_float(latest.get("userReportedSpamRatio")),
                    spf_success_ratio=_optional_float(latest.get("spfSuccessRatio")),
                    dkim_success_ratio=_optional_float(latest.get("dkimSuccessRatio")),
                    dmarc_success_ratio=_optional_float(latest.get("dmarcSuccessRatio")),
                    delivery_errors=list(latest.get("deliveryErrors") or []),
                    reason="Google Postmaster domainReputation is unspecified (insufficient Gmail traffic volume).",
                )

            return PostmasterTrafficSnapshot(
                available=True,
                source="google_postmaster",
                domain=clean_domain,
                traffic_date=_parse_traffic_date(latest.get("name")),
                domain_reputation=raw_rep,
                user_reported_spam_ratio=_optional_float(latest.get("userReportedSpamRatio")),
                spf_success_ratio=_optional_float(latest.get("spfSuccessRatio")),
                dkim_success_ratio=_optional_float(latest.get("dkimSuccessRatio")),
                dmarc_success_ratio=_optional_float(latest.get("dmarcSuccessRatio")),
                delivery_errors=list(latest.get("deliveryErrors") or []),
            )
    except Exception as exc:
        logger.warning("[POSTMASTER] Request error for %s: %s", clean_domain, exc)
        return PostmasterTrafficSnapshot(
            available=False,
            source="error",
            domain=clean_domain,
            reason=str(exc),
        )


__all__ = [
    "POSTMASTER_BASE_URL",
    "POSTMASTER_SCOPE",
    "PostmasterTrafficSnapshot",
    "fetch_postmaster_domain_traffic",
]
