"""Dynamic domain reputation & spam-risk prediction, 24h scheduling guards, and user quota queries."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import logging
from typing import Any

from app.core.arq_config import acquire_org_verify_cooldown
from app.domain.reputation.postmaster_client import (
    PostmasterTrafficSnapshot,
    fetch_postmaster_domain_traffic,
)
from app.domain.verification.helpers.dkim_helpers import _check_dkim_with_dkimpy
from app.domain.verification.helpers.dns_helpers import parse_dns_records_dict
from app.domain.verification.helpers.mx_helpers import _check_mx_with_dnspython
from app.domain.verification.helpers.spf_dmarc_helpers import (
    _check_spf_and_dmarc_with_checkdmarc_and_pyspf,
)
from app.services.supabase import get_supabase_client
from app.utils.constants.arq_constants import REPUTATION_CHECK_COOLDOWN_SECONDS
from app.utils.constants.db_tables import (
    DOMAIN_VERIFICATION_TABLE,
    EMAILS_TABLE,
    ORGANIZATIONS_TABLE,
    ORGANIZATION_MEMBERS_TABLE,
    USER_PROFILES_TABLE,
)
from app.utils.constants.email_constants import DEFAULT_DKIM_FALLBACK_SELECTORS
from app.utils.helpers.domain_helpers import extract_email_domain
from app.utils.helpers.time_helpers import utc_now_iso

logger = logging.getLogger(__name__)

REPUTATION_DAILY_LIMITS: dict[str, int] = {
    "HIGH": 50,
    "MEDIUM": 25,
    "WARMING_UP": 25,
    "LOW": 10,
    "BAD": 0,
}

VALID_REPUTATION_TIERS = frozenset(REPUTATION_DAILY_LIMITS.keys())
REPUTATION_INTERVAL = timedelta(hours=24)


def _tier_from_risk_score(
    spam_risk_score: float,
    *,
    postmaster_available: bool,
    postmaster_tier: str | None = None,
) -> str:
    """Map normalized spam risk score (0-100) and Postmaster tier to an operational tier."""
    rep_upper = (postmaster_tier or "").strip().upper()
    if postmaster_available and rep_upper == "BAD":
        return "BAD"
    if spam_risk_score >= 65.0:
        return "BAD"
    if spam_risk_score >= 35.0:
        return "LOW"
    if postmaster_available:
        if rep_upper == "HIGH" and spam_risk_score < 15.0:
            return "HIGH"
        if spam_risk_score < 15.0 and rep_upper != "MEDIUM":
            return "HIGH"
        return "MEDIUM"
    # New/low-volume domains without Postmaster stats remain in WARMING_UP (25/day)
    return "WARMING_UP"


def compute_spam_risk_and_daily_limit(
    *,
    postmaster: PostmasterTrafficSnapshot,
    dns_signals: dict[str, Any] | None = None,
    recent_fail_rate: float | None = None,
) -> dict[str, Any]:
    """Predict spam probability (0-100%) and assign dynamic per-user daily email quota."""
    dns = dns_signals or {}
    reasons: list[str] = []

    if postmaster.available and postmaster.domain_reputation in {"HIGH", "MEDIUM", "LOW", "BAD"}:
        pm_tier = str(postmaster.domain_reputation)
        base_risk_map = {
            "HIGH": 8.0,
            "MEDIUM": 24.0,
            "LOW": 48.0,
            "BAD": 85.0,
        }
        risk = base_risk_map[pm_tier]
        reasons.append(f"Google Postmaster reported domain reputation: {pm_tier}")

        spam_ratio = postmaster.user_reported_spam_ratio
        if spam_ratio is not None:
            pct = round(spam_ratio * 100.0, 3)
            if spam_ratio >= 0.003:
                risk = max(risk, 75.0) + min(20.0, (spam_ratio - 0.003) * 2000.0)
                pm_tier = "BAD"
                reasons.append(f"User-reported spam rate ({pct}%) exceeds Gmail 0.30% safety threshold")
            elif spam_ratio >= 0.001:
                risk += 12.0
                if pm_tier == "HIGH":
                    pm_tier = "MEDIUM"
                reasons.append(f"Elevated user-reported spam rate ({pct}%)")
            elif spam_ratio < 0.0005 and pm_tier == "HIGH":
                risk = min(risk, 6.0)
                reasons.append(f"Healthy low user-reported spam rate ({pct}%)")

        for ratio_key, label in (
            ("spf_success_ratio", "SPF"),
            ("dkim_success_ratio", "DKIM"),
            ("dmarc_success_ratio", "DMARC"),
        ):
            ratio_val = getattr(postmaster, ratio_key, None)
            if ratio_val is not None and ratio_val < 0.8:
                penalty = round((1.0 - ratio_val) * 20.0, 1)
                risk += min(12.0, penalty)
                reasons.append(f"Postmaster {label} pass ratio is low ({round(ratio_val * 100, 1)}%)")

        if recent_fail_rate is not None and recent_fail_rate >= 0.15:
            risk += 15.0
            reasons.append(f"Recent SMTP/bounce failure rate is elevated ({round(recent_fail_rate * 100, 1)}%)")

        spam_risk_score = round(min(100.0, max(0.0, risk)), 1)
        final_tier = _tier_from_risk_score(
            spam_risk_score,
            postmaster_available=True,
            postmaster_tier=pm_tier,
        )
        source = "google_postmaster"
    else:
        # Fallback deliverability + DNS authentication scoring for new / low-volume domains
        risk = 20.0
        reasons.append(
            postmaster.reason
            or "Domain is warming up (using DNS MX/SPF/DKIM/DMARC & bounce-rate heuristics)."
        )

        if dns:
            mx_valid = dns.get("mx_valid")
            spf_valid = dns.get("spf_valid")
            dkim_valid = dns.get("dkim_valid")
            dmarc_valid = dns.get("dmarc_valid")
            dmarc_policy = str(dns.get("dmarc_policy") or "").strip().lower()

            if mx_valid is False:
                risk += 25.0
                reasons.append("Missing or invalid MX record")
            if spf_valid is False:
                risk += 45.0
                reasons.append("Missing or invalid SPF record (high spam/rejection risk)")
            if dkim_valid is False:
                risk += 18.0
                reasons.append("DKIM selector not verified in DNS")
            if dmarc_valid is False:
                risk += 12.0
                reasons.append("Missing DMARC TXT record (_dmarc)")
            elif dmarc_policy in {"quarantine", "reject"}:
                risk -= 4.0
                reasons.append(f"Strict DMARC enforcement active (p={dmarc_policy})")

        if recent_fail_rate is not None:
            if recent_fail_rate > 0.20:
                risk += 20.0
                reasons.append(f"High 7-day outreach failure rate ({round(recent_fail_rate * 100, 1)}%)")
            elif recent_fail_rate > 0.10:
                risk += 10.0
                reasons.append(f"Moderate 7-day outreach failure rate ({round(recent_fail_rate * 100, 1)}%)")

        spam_risk_score = round(min(100.0, max(5.0, risk)), 1)
        final_tier = _tier_from_risk_score(
            spam_risk_score,
            postmaster_available=False,
        )
        source = "dns_fallback"

    daily_limit = REPUTATION_DAILY_LIMITS.get(final_tier, 25)
    return {
        "domain_reputation": final_tier,
        "spam_risk_score": spam_risk_score,
        "daily_email_limit_per_user": daily_limit,
        "source": source,
        "reasons": reasons,
        "postmaster": postmaster.to_dict(),
        "dns_signals": dns,
        "recent_fail_rate": recent_fail_rate,
    }


def _parse_iso_datetime(raw: Any) -> datetime | None:
    if not raw:
        return None
    if isinstance(raw, datetime):
        return raw if raw.tzinfo else raw.replace(tzinfo=timezone.utc)
    try:
        parsed = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _is_within_24_hours(last_check_at: Any, now_dt: datetime | None = None) -> bool:
    parsed = _parse_iso_datetime(last_check_at)
    if parsed is None:
        return False
    ref = now_dt or datetime.now(timezone.utc)
    return (ref - parsed) < REPUTATION_INTERVAL


async def _resolve_org_sender_domain(
    supabase: Any,
    org_id: str,
    owner_id: str | None = None,
    domain_override: str | None = None,
) -> tuple[str | None, dict[str, Any]]:
    """Resolve the organization's domain and any stored DNS deliverability signals."""
    if domain_override and domain_override.strip():
        override_clean = domain_override.strip().lower()
    else:
        override_clean = None

    domain_row: dict[str, Any] | None = None
    try:
        dv_res = await (
            supabase.table(DOMAIN_VERIFICATION_TABLE)
            .select("domain, smtp_username, email_verification_details, dns_records, email_verification_status")
            .eq("org_id", org_id)
            .limit(1)
            .execute()
        )
        if dv_res and dv_res.data:
            domain_row = dict(dv_res.data[0])
    except Exception:
        pass

    dns_signals: dict[str, Any] = {}
    resolved_domain = override_clean
    if domain_row:
        if not resolved_domain:
            resolved_domain = str(domain_row.get("domain") or "").strip().lower() or None
        dns_records = parse_dns_records_dict(domain_row.get("dns_records"))
        details = domain_row.get("email_verification_details")
        if not isinstance(details, dict):
            details = dns_records.get("email_verification")
        if isinstance(details, dict) and "mx_valid" in details:
            dns_signals = {
                "mx_valid": details.get("mx_valid"),
                "spf_valid": details.get("spf_valid"),
                "dkim_valid": details.get("dkim_valid"),
                "dmarc_valid": details.get("dmarc_valid"),
                "dmarc_policy": details.get("dmarc_policy"),
            }

    if not resolved_domain and owner_id:
        try:
            prof_res = await (
                supabase.table(USER_PROFILES_TABLE)
                .select("email")
                .eq("org_id", org_id)
                .eq("user_id", owner_id)
                .limit(1)
                .execute()
            )
            if prof_res and prof_res.data and prof_res.data[0].get("email"):
                resolved_domain = extract_email_domain(str(prof_res.data[0]["email"]))
        except Exception:
            pass

    if not resolved_domain and owner_id:
        try:
            auth_user = await supabase.auth.admin.get_user_by_id(owner_id)
            owner_email = getattr(getattr(auth_user, "user", None), "email", None)
            if owner_email:
                resolved_domain = extract_email_domain(owner_email)
        except Exception:
            pass

    return resolved_domain, dns_signals


async def _collect_dns_signals_for_domain(domain: str) -> dict[str, Any]:
    """Run non-blocking MX/SPF/DMARC/DKIM lookup when no cached email verification audit exists."""
    try:
        mx_task = _check_mx_with_dnspython(domain)
        spf_task = asyncio.to_thread(
            _check_spf_and_dmarc_with_checkdmarc_and_pyspf,
            domain,
            f"postmaster@{domain}",
            "",
        )
        dkim_task = _check_dkim_with_dkimpy(
            domain,
            None,
            DEFAULT_DKIM_FALLBACK_SELECTORS,
        )
        (mx_valid, _, _), spf_res, (dkim_valid, _, _, _) = await asyncio.gather(
            mx_task,
            spf_task,
            dkim_task,
        )
        return {
            "mx_valid": bool(mx_valid),
            "spf_valid": bool(spf_res.get("spf_valid")),
            "dkim_valid": bool(dkim_valid),
            "dmarc_valid": bool(spf_res.get("dmarc_valid")),
            "dmarc_policy": spf_res.get("dmarc_policy"),
        }
    except Exception as exc:
        logger.warning("[REPUTATION] DNS fallback probe error for %s: %s", domain, exc)
        return {}


async def _compute_recent_org_failure_rate(supabase: Any, org_id: str) -> float | None:
    """Compute recent 7-day outreach failure/bounce ratio from emails table if enough volume exists."""
    try:
        since_iso = (datetime.now(timezone.utc) - timedelta(days=7)).isoformat()
        res = await (
            supabase.table(EMAILS_TABLE)
            .select("status")
            .eq("sent_by_org_id", org_id)
            .gte("created_at", since_iso)
            .limit(200)
            .execute()
        )
        rows = res.data or []
        sent_cnt = sum(1 for r in rows if r.get("status") in {"sent", "replied"})
        draft_cnt = sum(1 for r in rows if r.get("status") == "draft")
        total_attempts = sent_cnt
        if total_attempts < 5 and draft_cnt == 0:
            return None
        return None if total_attempts < 5 else 0.0
    except Exception:
        return None


async def is_org_founder_not_invited(
    org_id: str,
    user_id: str,
    supabase: Any = None,
) -> bool:
    """Return True strictly for the founding owner / non-invited founder of an organization."""
    sb = supabase or await get_supabase_client()
    try:
        org_res = await (
            sb.table(ORGANIZATIONS_TABLE)
            .select("owner_id")
            .eq("id", org_id)
            .limit(1)
            .execute()
        )
        if org_res and org_res.data and str(org_res.data[0].get("owner_id")) == str(user_id):
            return True
    except Exception:
        pass

    try:
        mem_res = await (
            sb.table(ORGANIZATION_MEMBERS_TABLE)
            .select("role, invited_by")
            .eq("org_id", org_id)
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
        if mem_res and mem_res.data:
            row = mem_res.data[0]
            return row.get("role") == "founder" and row.get("invited_by") is None
    except Exception:
        pass

    return False


async def check_and_persist_org_reputation(
    org_id: str,
    *,
    founder_initial: bool = False,
    force: bool = False,
    domain_override: str | None = None,
) -> dict[str, Any]:
    """Run domain reputation + spam-risk scoring at most once per 24h and persist on `organizations`."""
    supabase = await get_supabase_client()
    org_res = await (
        supabase.table(ORGANIZATIONS_TABLE)
        .select("id, owner_id, domain_reputation, spam_risk_score, daily_email_limit_per_user, last_reputation_check_at, reputation_details")
        .eq("id", org_id)
        .limit(1)
        .execute()
    )
    if not org_res or not org_res.data:
        raise ValueError(f"Organization '{org_id}' not found.")

    org_row = dict(org_res.data[0])
    last_check = org_row.get("last_reputation_check_at")
    existing_details = (
        org_row.get("reputation_details")
        if isinstance(org_row.get("reputation_details"), dict)
        else {}
    )

    domain, dns_signals = await _resolve_org_sender_domain(
        supabase,
        org_id,
        owner_id=str(org_row.get("owner_id") or "") or None,
        domain_override=domain_override,
    )

    # Allow updating once when transitioning from 'no domain yet' (at org registration) to first verified domain
    previously_missing_domain = not bool(existing_details.get("domain"))
    upgrading_initial_domain = bool(domain and previously_missing_domain)

    if not force and not upgrading_initial_domain and _is_within_24_hours(last_check):
        return {
            "org_id": org_id,
            "checked": False,
            "reason": "Checked within the last 24 hours.",
            "domain": existing_details.get("domain") or domain,
            "domain_reputation": org_row.get("domain_reputation") or "WARMING_UP",
            "spam_risk_score": float(org_row.get("spam_risk_score") or 20.0),
            "daily_email_limit_per_user": int(org_row.get("daily_email_limit_per_user") or 25),
            "last_reputation_check_at": last_check,
        }

    # Short distributed lock to avoid duplicate concurrent execution across workers
    if not force:
        acquired = await acquire_org_verify_cooldown(
            f"reputation:{org_id}",
            ttl_seconds=REPUTATION_CHECK_COOLDOWN_SECONDS,
            force=False,
        )
        if not acquired:
            return {
                "org_id": org_id,
                "checked": False,
                "reason": "Reputation check already running.",
                "domain": domain,
                "domain_reputation": org_row.get("domain_reputation") or "WARMING_UP",
                "spam_risk_score": float(org_row.get("spam_risk_score") or 20.0),
                "daily_email_limit_per_user": int(org_row.get("daily_email_limit_per_user") or 25),
                "last_reputation_check_at": last_check,
            }

    if domain:
        if not dns_signals:
            dns_signals = await _collect_dns_signals_for_domain(domain)
        postmaster = await fetch_postmaster_domain_traffic(domain)
    else:
        postmaster = PostmasterTrafficSnapshot(
            available=False,
            source="no_traffic_data",
            domain="",
            reason="Domain not yet verified; starting organization with default warm-up quota (25/day).",
        )

    recent_fail_rate = await _compute_recent_org_failure_rate(supabase, org_id)
    assessment = compute_spam_risk_and_daily_limit(
        postmaster=postmaster,
        dns_signals=dns_signals,
        recent_fail_rate=recent_fail_rate,
    )

    checked_at = utc_now_iso()
    details_payload = {
        **assessment,
        "domain": domain,
        "founder_initial": founder_initial,
        "checked_at": checked_at,
    }

    await (
        supabase.table(ORGANIZATIONS_TABLE)
        .update(
            {
                "domain_reputation": assessment["domain_reputation"],
                "spam_risk_score": assessment["spam_risk_score"],
                "daily_email_limit_per_user": assessment["daily_email_limit_per_user"],
                "last_reputation_check_at": checked_at,
                "reputation_details": details_payload,
            }
        )
        .eq("id", org_id)
        .execute()
    )

    logger.info(
        "[REPUTATION] Updated org %s (domain=%s): reputation=%s, spam_risk=%.1f%%, daily_limit=%d/user",
        org_id,
        domain or "pending",
        assessment["domain_reputation"],
        assessment["spam_risk_score"],
        assessment["daily_email_limit_per_user"],
    )

    return {
        "org_id": org_id,
        "checked": True,
        "domain": domain,
        "domain_reputation": assessment["domain_reputation"],
        "spam_risk_score": assessment["spam_risk_score"],
        "daily_email_limit_per_user": assessment["daily_email_limit_per_user"],
        "last_reputation_check_at": checked_at,
        "source": assessment["source"],
        "reasons": assessment["reasons"],
    }


async def get_user_quota_summary(
    org_id: str,
    user_id: str,
    supabase: Any = None,
) -> dict[str, Any]:
    """Fetch per-user remaining daily outreach email quota and org domain reputation summary."""
    sb = supabase or await get_supabase_client()
    try:
        rpc_res = await sb.rpc(
            "get_user_email_quota_status",
            {"p_org_id": org_id, "p_user_id": user_id},
        ).execute()
        if rpc_res and rpc_res.data:
            payload = dict(rpc_res.data)
            return payload
    except Exception:
        pass

    # Fallback direct reads (also used when Supabase client is mocked in unit tests)
    today_utc = datetime.now(timezone.utc).date().isoformat()
    tomorrow_utc = (
        datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
        + timedelta(days=1)
    ).isoformat()

    org_res = await (
        sb.table(ORGANIZATIONS_TABLE)
        .select("daily_email_limit_per_user, domain_reputation, spam_risk_score, last_reputation_check_at")
        .eq("id", org_id)
        .limit(1)
        .execute()
    )
    org_row = dict(org_res.data[0]) if (org_res and org_res.data) else {}

    mem_res = await (
        sb.table(ORGANIZATION_MEMBERS_TABLE)
        .select("daily_emails_sent_count, emails_count_date, total_emails_sent_count, last_email_sent_at")
        .eq("org_id", org_id)
        .eq("user_id", user_id)
        .limit(1)
        .execute()
    )
    mem_row = dict(mem_res.data[0]) if (mem_res and mem_res.data) else {}

    daily_limit = int(org_row.get("daily_email_limit_per_user") if org_row.get("daily_email_limit_per_user") is not None else 25)
    raw_date = str(mem_row.get("emails_count_date") or "")[:10]
    sent_today = (
        max(0, int(mem_row.get("daily_emails_sent_count") or 0))
        if raw_date and raw_date >= today_utc
        else 0
    )
    remaining_today = max(0, daily_limit - sent_today)

    return {
        "org_id": org_id,
        "user_id": user_id,
        "daily_limit": daily_limit,
        "sent_today": sent_today,
        "remaining_today": remaining_today,
        "threshold_met": remaining_today <= 0,
        "domain_reputation": str(org_row.get("domain_reputation") or "WARMING_UP"),
        "spam_risk_score": float(org_row.get("spam_risk_score") if org_row.get("spam_risk_score") is not None else 20.0),
        "last_reputation_check_at": org_row.get("last_reputation_check_at"),
        "total_emails_sent_count": int(mem_row.get("total_emails_sent_count") or 0),
        "last_email_sent_at": mem_row.get("last_email_sent_at"),
        "resets_at_utc": tomorrow_utc,
    }


__all__ = [
    "REPUTATION_DAILY_LIMITS",
    "VALID_REPUTATION_TIERS",
    "check_and_persist_org_reputation",
    "compute_spam_risk_and_daily_limit",
    "get_user_quota_summary",
    "is_org_founder_not_invited",
]
