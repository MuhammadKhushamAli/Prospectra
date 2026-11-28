"""Service client for self-hosted Reacher email verification."""

from dataclasses import dataclass
from typing import Any, Dict, Optional

import httpx
from tenacity import retry, retry_if_exception_type, stop_after_attempt, wait_random_exponential

from app.services.helpers.reacher_helpers import (
    build_reacher_headers,
    extract_reacher_fields,
)
from app.utils.constants.prospecting_constants import (
    REACHER_ACCEPT_MX_ON_SMTP_TIMEOUT,
    REACHER_ACCEPT_RISKY_DEFAULT,
    REACHER_BASE_URL,
    REACHER_SECRET,
    REACHER_TIMEOUT,
)
from app.utils.helpers.domain_helpers import extract_registered_domain


@dataclass
class ReacherResult:
    """Parsed response from Reacher email verification."""

    email: str
    is_reachable: str  # 'safe' | 'risky' | 'invalid' | 'unknown'
    is_catch_all: Optional[bool] = None
    is_deliverable: Optional[bool] = None
    can_connect_smtp: Optional[bool] = None
    is_role_account: Optional[bool] = None
    is_disposable: Optional[bool] = None
    accepts_mail: Optional[bool] = None
    raw: Optional[Dict[str, Any]] = None


def is_acceptable_email(
    result: ReacherResult,
    accept_risky: Optional[bool] = None,
) -> bool:
    """Determine whether a Reacher email verification result qualifies as reachable."""
    if result.is_disposable:
        return False

    if result.is_reachable == "safe":
        return True

    # Accept B2B role accounts (e.g. contact@, info@, sales@) when SMTP explicitly confirmed
    # deliverability on a non-catch-all server (Reacher marks role accounts 'risky' even when deliverable).
    if (
        result.is_reachable == "risky"
        and result.is_deliverable is True
        and result.is_catch_all is False
    ):
        return True

    should_accept_risky = (
        accept_risky if accept_risky is not None else REACHER_ACCEPT_RISKY_DEFAULT
    )
    if should_accept_risky and result.is_reachable == "risky" and result.is_catch_all:
        return True

    return False


def is_mx_fallback_acceptable(
    result: ReacherResult,
    *,
    email_source: str,
    company_domain: Optional[str],
    allow_mx_fallback: Optional[bool] = None,
) -> bool:
    """Accept directly-scraped, same-domain, MX-valid emails when Reacher returns 'unknown' (SMTP timeout/block)."""
    enabled = (
        allow_mx_fallback
        if allow_mx_fallback is not None
        else REACHER_ACCEPT_MX_ON_SMTP_TIMEOUT
    )
    if not enabled:
        return False
    if result.is_reachable != "unknown":
        return False
    if result.accepts_mail is not True:
        return False
    if result.is_disposable is True:
        return False
    if (email_source or "").strip().lower() != "scraped":
        return False
    _, _, email_host = (result.email or "").strip().lower().rpartition("@")
    email_dom = extract_registered_domain(email_host)
    comp_dom = extract_registered_domain(company_domain or "")
    return bool(email_dom and comp_dom and email_dom == comp_dom)


@retry(
    stop=stop_after_attempt(2),
    wait=wait_random_exponential(min=1, max=4),
    retry=retry_if_exception_type((httpx.ConnectError, httpx.RemoteProtocolError)),
    reraise=True,
)
async def check_email_reacher(
    client: httpx.AsyncClient,
    email: str,
    timeout: Optional[float] = None,
) -> ReacherResult:
    """Query self-hosted Reacher to verify a single email address."""
    headers = build_reacher_headers()
    request_timeout = timeout or REACHER_TIMEOUT

    response = await client.post(
        f"{REACHER_BASE_URL}/v0/check_email",
        json={"to_email": email},
        headers=headers,
        timeout=request_timeout,
    )
    response.raise_for_status()
    data = response.json()
    fields = extract_reacher_fields(data)

    return ReacherResult(
        email=email,
        raw=data,
        **fields,
    )


async def check_reacher_health(client: httpx.AsyncClient) -> bool:
    """Quick check to confirm Reacher container connectivity."""
    try:
        res = await client.get(f"{REACHER_BASE_URL}/v0/check_email", timeout=5.0)
        return res.status_code in (200, 400, 405)
    except Exception:
        return False


__all__ = [
    "REACHER_ACCEPT_MX_ON_SMTP_TIMEOUT",
    "REACHER_ACCEPT_RISKY_DEFAULT",
    "REACHER_BASE_URL",
    "REACHER_SECRET",
    "REACHER_TIMEOUT",
    "ReacherResult",
    "check_email_reacher",
    "check_reacher_health",
    "is_acceptable_email",
    "is_mx_fallback_acceptable",
]
