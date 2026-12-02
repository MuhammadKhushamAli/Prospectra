"""Live and cached organization Domain DNS + Email/SMTP health checks and re-verification."""

from __future__ import annotations

from dataclasses import dataclass
import logging
from typing import Any

from app.domain.verification.email_verifier import verify_email_and_smtp
from app.domain.verification.helpers.dns_helpers import parse_dns_records_dict
from app.domain.verification.helpers.domain_db_helpers import (
    build_email_verification_db_payloads,
    fetch_existing_domain_record,
    persist_email_verification_payload,
)
from app.domain.verification.service import domain_verification
from app.email.helpers.credentials_helpers import extract_smtp_fields_from_row
from app.services.supabase import get_supabase_client
from app.utils.constants.db_tables import DOMAIN_VERIFICATION_TABLE

logger = logging.getLogger(__name__)

CODE_VERIFIED = "VERIFIED"
CODE_DOMAIN_NOT_VERIFIED = "DOMAIN_NOT_VERIFIED"
CODE_EMAIL_NOT_VERIFIED = "EMAIL_NOT_VERIFIED"
CODE_DOMAIN_AND_EMAIL_NOT_VERIFIED = "DOMAIN_AND_EMAIL_NOT_VERIFIED"


@dataclass(slots=True)
class OrgVerificationHealth:
    """Unified organization verification health state for Domain DNS and Email/SMTP."""

    org_id: str
    domain: str | None
    has_record: bool
    domain_verified: bool
    email_verified: bool
    domain_status: str
    email_status: str
    domain_error: str | None
    email_error: str | None
    verification_code: str
    message: str

    @property
    def is_fully_verified(self) -> bool:
        return self.domain_verified and self.email_verified

    def to_error_detail(self) -> dict[str, Any]:
        """Structured HTTP 403 error payload consumed by the mobile/web Axios interceptor."""
        return {
            "code": self.verification_code,
            "message": self.message,
            "org_id": self.org_id,
            "domain": self.domain,
            "domain_verified": self.domain_verified,
            "email_verified": self.email_verified,
            "domain_status": self.domain_status,
            "email_status": self.email_status,
            "domain_error": self.domain_error,
            "email_error": self.email_error,
        }

    def to_dict(self) -> dict[str, Any]:
        """Full serializable status dictionary."""
        return {
            "org_id": self.org_id,
            "domain": self.domain,
            "has_record": self.has_record,
            "verified": self.is_fully_verified,
            "domain_verified": self.domain_verified,
            "email_verified": self.email_verified,
            "domain_status": self.domain_status,
            "email_status": self.email_status,
            "domain_error": self.domain_error,
            "email_error": self.email_error,
            "verification_code": self.verification_code,
            "message": self.message,
        }


def _extract_stored_email_errors(
    record: dict[str, Any],
    dns_records: dict[str, Any],
) -> str | None:
    """Extract human-readable SMTP/email verification error text from stored JSON columns."""
    details = record.get("email_verification_details")
    if not isinstance(details, dict):
        details = dns_records.get("email_verification")
    if isinstance(details, dict):
        raw_errors = details.get("errors")
        if isinstance(raw_errors, list):
            cleaned = [str(item).strip() for item in raw_errors if str(item).strip()]
            if cleaned:
                return "; ".join(cleaned)
        single_err = details.get("error")
        if single_err and str(single_err).strip():
            return str(single_err).strip()
    return None


def build_health_from_record(
    org_id: str,
    record: dict[str, Any] | None,
    *,
    domain_error_override: str | None = None,
    email_error_override: str | None = None,
) -> OrgVerificationHealth:
    """Compute OrgVerificationHealth from a `domain_verifications` row (or None)."""
    if not record:
        domain_err = (
            domain_error_override
            or "Organization domain ownership has not been verified yet."
        )
        email_err = (
            email_error_override
            or "Sender email and SMTP configuration have not been verified yet."
        )
        return OrgVerificationHealth(
            org_id=org_id,
            domain=None,
            has_record=False,
            domain_verified=False,
            email_verified=False,
            domain_status="missing",
            email_status="missing",
            domain_error=domain_err,
            email_error=email_err,
            verification_code=CODE_DOMAIN_AND_EMAIL_NOT_VERIFIED,
            message="Domain DNS and sender email verification are required before continuing.",
        )

    domain = str(record.get("domain") or "").strip() or None
    dns_records = parse_dns_records_dict(record.get("dns_records"))

    domain_status = str(record.get("verification_status") or "pending").strip().lower()
    domain_verified = domain_status == "verified"

    raw_email_status = record.get("email_verification_status")
    if not raw_email_status:
        email_ver_dict = dns_records.get("email_verification")
        if isinstance(email_ver_dict, dict):
            raw_email_status = email_ver_dict.get("status") or (
                "verified" if email_ver_dict.get("verified") is True else None
            )
    email_status = str(raw_email_status or "pending").strip().lower()
    email_verified = email_status == "verified"

    domain_error: str | None = None
    if not domain_verified:
        domain_label = domain or "your organization domain"
        domain_error = domain_error_override or (
            f"DNS TXT verification record (_prospectra.{domain_label}) could not be verified."
            if domain_status == "failed"
            else f"Domain ownership for {domain_label} is not verified."
        )

    email_error: str | None = None
    if not email_verified:
        stored_err = _extract_stored_email_errors(record, dns_records)
        email_error = (
            email_error_override
            or stored_err
            or (
                "Sender email & SMTP authentication failed. Please check your SMTP credentials."
                if email_status == "failed"
                else "Sender email & SMTP configuration is not verified."
            )
        )

    if domain_verified and email_verified:
        code = CODE_VERIFIED
        message = "Organization domain and sender email are verified."
    elif not domain_verified and not email_verified:
        code = CODE_DOMAIN_AND_EMAIL_NOT_VERIFIED
        message = "Both domain DNS and sender email/SMTP verification failed or are incomplete."
    elif not domain_verified:
        code = CODE_DOMAIN_NOT_VERIFIED
        message = domain_error or "Organization domain DNS is not verified."
    else:
        code = CODE_EMAIL_NOT_VERIFIED
        message = email_error or "Organization sender email/SMTP is not verified."

    return OrgVerificationHealth(
        org_id=org_id,
        domain=domain,
        has_record=True,
        domain_verified=domain_verified,
        email_verified=email_verified,
        domain_status=domain_status,
        email_status=email_status,
        domain_error=domain_error,
        email_error=email_error,
        verification_code=code,
        message=message,
    )


async def get_org_verification_health_from_db(
    org_id: str,
    supabase: Any = None,
) -> OrgVerificationHealth:
    """Fast single-row DB lookup returning the organization's current verification health."""
    supabase_client = supabase or await get_supabase_client()
    record = await fetch_existing_domain_record(
        supabase_client,
        org_id,
        DOMAIN_VERIFICATION_TABLE,
    )
    return build_health_from_record(org_id, record)


async def _mark_email_verification_failed(
    supabase_client: Any,
    org_id: str,
    existing_dns_records: dict[str, Any],
    error_message: str,
) -> None:
    """Persist `email_verification_status = 'failed'` with explicit error details."""
    existing_email_ver = (
        existing_dns_records.get("email_verification")
        if isinstance(existing_dns_records.get("email_verification"), dict)
        else {}
    )
    failure_details = {
        **existing_email_ver,
        "status": "failed",
        "verified": False,
        "errors": [error_message],
    }
    updated_dns_records = {
        **existing_dns_records,
        "email_verification": failure_details,
    }
    full_payload = {
        "email_verification_status": "failed",
        "email_verified_at": None,
        "email_verification_details": failure_details,
        "dns_records": updated_dns_records,
    }
    await persist_email_verification_payload(
        supabase_client=supabase_client,
        org_id=org_id,
        updated_dns_records=updated_dns_records,
        full_update_payload=full_payload,
        table_name=DOMAIN_VERIFICATION_TABLE,
    )


async def reverify_org_domain_and_email(org_id: str) -> OrgVerificationHealth:
    """Run live DNS TXT verification and live Email/SMTP verification for `org_id` and persist results."""
    logger.info("[ORG REVERIFY] Starting live domain DNS + email/SMTP re-verification for org_id=%s", org_id)
    supabase_client = await get_supabase_client()

    resp = await (
        supabase_client
        .table(DOMAIN_VERIFICATION_TABLE)
        .select("*")
        .eq("org_id", org_id)
        .limit(1)
        .execute()
    )
    if not resp.data:
        logger.warning("[ORG REVERIFY] No domain_verifications record found for org_id=%s", org_id)
        return build_health_from_record(org_id, None)

    record = dict(resp.data[0])
    domain = str(record.get("domain") or "").strip()
    existing_dns_records = parse_dns_records_dict(record.get("dns_records"))
    record["dns_records"] = existing_dns_records

    domain_err_override: str | None = None
    email_err_override: str | None = None

    # 1. Live Domain DNS TXT verification
    if not domain or not existing_dns_records.get("value"):
        domain_ok = False
        domain_err_override = "Domain or DNS TXT verification token is missing."
        try:
            await (
                supabase_client
                .table(DOMAIN_VERIFICATION_TABLE)
                .update({"verification_status": "failed"})
                .eq("org_id", org_id)
                .execute()
            )
        except Exception as exc:
            logger.warning("[ORG REVERIFY] Could not mark missing domain token failed for org %s: %s", org_id, exc)
    else:
        domain_ok = await domain_verification(org_id)
        if not domain_ok:
            domain_err_override = (
                f"DNS TXT verification record (_prospectra.{domain}) was not found or does not match."
            )

    # 2. Live Email & SMTP verification using stored org credentials
    smtp_fields = extract_smtp_fields_from_row(record)
    smtp_config = (
        existing_dns_records.get("smtp_config")
        if isinstance(existing_dns_records.get("smtp_config"), dict)
        else {}
    )

    sender_email = (smtp_fields.get("sender_email") or smtp_fields.get("smtp_username") or "").strip().lower()
    smtp_server = (smtp_fields.get("smtp_server") or "").strip()
    smtp_port = int(smtp_fields.get("smtp_port") or 587)
    smtp_username = (smtp_fields.get("smtp_username") or sender_email).strip()
    smtp_password = (smtp_fields.get("smtp_password") or "").strip()

    is_custom_provider = bool(smtp_config.get("is_custom_provider"))
    stored_provider_id = (
        str(smtp_config.get("email_provider_id") or record.get("esp_provider") or "").strip()
    )
    stored_provider_label = (
        str(smtp_config.get("email_provider") or record.get("email_provider") or "").strip()
    )
    email_provider = "other" if is_custom_provider else (stored_provider_id or "google_workspace")
    custom_email_provider = (
        (stored_provider_label or stored_provider_id or "Custom SMTP")
        if (is_custom_provider or email_provider == "other")
        else None
    )
    dkim_selector = (
        record.get("dkim_selector")
        or smtp_config.get("dkim_selector")
        or None
    )

    if not domain or not sender_email or not smtp_server or not smtp_password:
        email_err_override = (
            "SMTP credentials are missing or incomplete. Please verify your sender email and SMTP settings."
        )
        await _mark_email_verification_failed(
            supabase_client=supabase_client,
            org_id=org_id,
            existing_dns_records=existing_dns_records,
            error_message=email_err_override,
        )
    else:
        try:
            smtp_result = await verify_email_and_smtp(
                sender_email=sender_email,
                expected_domain=domain,
                email_provider=email_provider,
                custom_email_provider=custom_email_provider,
                smtp_server=smtp_server,
                smtp_port=smtp_port,
                smtp_username=smtp_username,
                smtp_password=smtp_password,
                dkim_selector=dkim_selector,
            )
            if not smtp_result.verified and smtp_result.errors:
                email_err_override = "; ".join(smtp_result.errors)

            # Refresh dns_records in case domain_verification updated row metadata
            refreshed = await fetch_existing_domain_record(
                supabase_client,
                org_id,
                DOMAIN_VERIFICATION_TABLE,
            )
            latest_dns = parse_dns_records_dict(
                refreshed.get("dns_records") if refreshed else existing_dns_records
            )
            updated_dns_records, full_update_payload = build_email_verification_db_payloads(
                result=smtp_result,
                existing_dns_records=latest_dns,
                clean_smtp_username=smtp_username,
                clean_smtp_password=smtp_password,
            )
            await persist_email_verification_payload(
                supabase_client=supabase_client,
                org_id=org_id,
                updated_dns_records=updated_dns_records,
                full_update_payload=full_update_payload,
                table_name=DOMAIN_VERIFICATION_TABLE,
            )
        except ValueError as val_err:
            email_err_override = str(val_err)
            await _mark_email_verification_failed(
                supabase_client=supabase_client,
                org_id=org_id,
                existing_dns_records=existing_dns_records,
                error_message=email_err_override,
            )

    final_record = await fetch_existing_domain_record(
        supabase_client,
        org_id,
        DOMAIN_VERIFICATION_TABLE,
    )
    health = build_health_from_record(
        org_id,
        final_record,
        domain_error_override=domain_err_override,
        email_error_override=email_err_override,
    )
    logger.info(
        "[ORG REVERIFY] Completed for org_id=%s: domain_verified=%s, email_verified=%s, code=%s",
        org_id,
        health.domain_verified,
        health.email_verified,
        health.verification_code,
    )
    return health


__all__ = [
    "CODE_DOMAIN_AND_EMAIL_NOT_VERIFIED",
    "CODE_DOMAIN_NOT_VERIFIED",
    "CODE_EMAIL_NOT_VERIFIED",
    "CODE_VERIFIED",
    "OrgVerificationHealth",
    "build_health_from_record",
    "get_org_verification_health_from_db",
    "reverify_org_domain_and_email",
]
