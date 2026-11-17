"""IMAP Sent mailbox persistence helper for saving sent outreach emails."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any, Iterable

from imap_tools import FolderInfo, MailBox, MailBoxStartTls

from app.core.logging_config import get_node_logger
from app.email.models import EmailCredentials
from app.utils.constants.email_constants import DEFAULT_IMAP_PORT

logger = get_node_logger("imap_sent_helpers")

# Standard sent folder candidate names ordered by prevalence
COMMON_SENT_CANDIDATES: tuple[str, ...] = (
    "[Gmail]/Sent Mail",
    "[Google Mail]/Sent Mail",
    "Sent Items",
    "Sent Messages",
    "Sent",
    "INBOX.Sent",
    "INBOX/Sent",
)


def get_fallback_sent_folder(
    esp_provider: str | None = None,
    imap_server: str | None = None,
) -> str:
    """Determine the most likely Sent folder name based on provider or host."""
    prov = (esp_provider or "").lower().strip()
    server = (imap_server or "").lower().strip()

    if prov == "google_workspace" or "gmail" in server or "google" in server:
        return "[Gmail]/Sent Mail"
    if prov == "microsoft_365" or "outlook" in server or "office365" in server:
        return "Sent Items"
    return "Sent"


def resolve_imap_sent_folder(
    folders: Iterable[FolderInfo],
    esp_provider: str | None = None,
    imap_server: str | None = None,
) -> str:
    """Intelligently determine the sender's Sent mailbox folder from IMAP folder list."""
    folder_list = list(folders) if folders else []
    if not folder_list:
        return get_fallback_sent_folder(esp_provider, imap_server)

    # 1. RFC 6154 SPECIAL-USE attribute check: folder with \Sent flag
    for folder in folder_list:
        for flag in folder.flags:
            clean_flag = flag.lower().lstrip("\\")
            if clean_flag == "sent":
                return folder.name

    # 2. Exact case-insensitive match against standard Sent folder candidates
    folder_map = {f.name.lower(): f.name for f in folder_list}
    for candidate in COMMON_SENT_CANDIDATES:
        if candidate.lower() in folder_map:
            return folder_map[candidate.lower()]

    # 3. Path / hierarchy heuristic (e.g. "INBOX/Sent" or "Personal/Sent")
    for folder in folder_list:
        name_lower = folder.name.lower()
        delim = folder.delim or "/"
        parts = [p.strip() for p in name_lower.split(delim)]
        if "sent" in parts or "sent items" in parts or "sent mail" in parts:
            return folder.name

    # 4. Substring fallback
    for folder in folder_list:
        if "sent" in folder.name.lower():
            return folder.name

    # 5. Fallback based on provider
    return get_fallback_sent_folder(esp_provider, imap_server)


def get_candidate_sent_folders(
    primary_folder: str,
    esp_provider: str | None = None,
    imap_server: str | None = None,
) -> list[str]:
    """Return an ordered list of candidate Sent folders to try appending to."""
    candidates = [primary_folder]
    fallback = get_fallback_sent_folder(esp_provider, imap_server)
    if fallback not in candidates:
        candidates.append(fallback)
    for c in COMMON_SENT_CANDIDATES:
        if c not in candidates:
            candidates.append(c)
    return candidates


def create_mailbox_client(
    host: str,
    port: int,
    timeout: float = 15.0,
) -> MailBox | MailBoxStartTls:
    """Instantiate the appropriate MailBox client based on port."""
    if port == 143:
        return MailBoxStartTls(host, port=port, timeout=timeout)
    return MailBox(host, port=port or DEFAULT_IMAP_PORT, timeout=timeout)


def append_single_message(
    mailbox: Any,
    raw_message: bytes,
    candidate_folders: list[str],
) -> tuple[bool, str, str | None]:
    """Try appending a raw RFC-822 email message to candidate Sent folders until one succeeds."""
    last_err: str | None = None
    now_dt = datetime.now(timezone.utc)

    for folder in candidate_folders:
        try:
            mailbox.append(
                message=raw_message,
                folder=folder,
                dt=now_dt,
                flag_set=(r"\Seen",),
            )
            return True, folder, None
        except Exception as exc:
            last_err = str(exc)
            logger.debug(f"[IMAP APPEND] Folder '{folder}' failed: {exc}")
            continue

    return False, "", last_err


def append_messages_to_imap_sync(
    credentials: EmailCredentials,
    messages: list[bytes],
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Synchronously connect to IMAP, resolve the Sent folder, and append messages."""
    if not messages:
        return {"success": True, "appended": 0, "folder": None, "error": None}

    username = (credentials.smtp_username or credentials.sender_email or "").strip()
    password = (credentials.smtp_password or "").strip()
    if not username or not password:
        logger.warning("[IMAP SENT APPEND] Skipped: missing IMAP username or password.")
        return {"success": False, "appended": 0, "folder": None, "error": "Missing credentials"}

    hosts_to_try: list[tuple[str, int]] = []
    if credentials.imap_server and credentials.imap_server.strip():
        hosts_to_try.append((credentials.imap_server.strip(), credentials.imap_port or DEFAULT_IMAP_PORT))
    if credentials.smtp_server and credentials.smtp_server.strip():
        smtp_clean = credentials.smtp_server.strip()
        if (smtp_clean, DEFAULT_IMAP_PORT) not in hosts_to_try:
            hosts_to_try.append((smtp_clean, DEFAULT_IMAP_PORT))

    if not hosts_to_try:
        logger.warning("[IMAP SENT APPEND] Skipped: no IMAP or SMTP server host configured.")
        return {"success": False, "appended": 0, "folder": None, "error": "No IMAP host"}

    last_error: Exception | None = None
    for host, port in hosts_to_try:
        try:
            logger.info(
                f"[IMAP SENT APPEND] Connecting to {host}:{port} to persist {len(messages)} sent email(s) for {username}..."
            )
            client = create_mailbox_client(host, port, timeout=timeout)
            with client.login(username, password, initial_folder=None) as mailbox:
                try:
                    folders = mailbox.folder.list()
                except Exception as list_err:
                    logger.debug(f"[IMAP SENT APPEND] Could not list folders on {host}: {list_err}")
                    folders = []

                primary_sent = resolve_imap_sent_folder(
                    folders=folders,
                    esp_provider=credentials.esp_provider,
                    imap_server=host,
                )
                candidate_folders = get_candidate_sent_folders(
                    primary_folder=primary_sent,
                    esp_provider=credentials.esp_provider,
                    imap_server=host,
                )

                appended_count = 0
                successful_folder = primary_sent
                for idx, raw_msg in enumerate(messages):
                    ok, target_f, err = append_single_message(mailbox, raw_msg, candidate_folders)
                    if ok:
                        appended_count += 1
                        successful_folder = target_f
                        logger.info(
                            f"[IMAP SENT APPEND] Successfully appended message ({idx + 1}/{len(messages)}) "
                            f"to '{target_f}' folder on {host} for {credentials.sender_email}"
                        )
                    else:
                        logger.warning(
                            f"[IMAP SENT APPEND] Failed to append message ({idx + 1}/{len(messages)}) "
                            f"to any candidate sent folder on {host}: {err}"
                        )

                return {
                    "success": appended_count > 0,
                    "appended": appended_count,
                    "folder": successful_folder,
                    "error": None if appended_count == len(messages) else "Some messages failed to append",
                }
        except Exception as host_err:
            last_error = host_err
            logger.warning(f"[IMAP SENT APPEND] Attempt on {host}:{port} failed: {host_err}")
            continue

    logger.warning(
        f"[IMAP SENT APPEND WARNING] Could not persist sent email(s) to IMAP on any host: {last_error}"
    )
    return {"success": False, "appended": 0, "folder": None, "error": str(last_error)}


async def append_sent_messages_to_imap(
    credentials: EmailCredentials,
    messages: list[bytes],
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Asynchronously persist sent outreach emails to the sender's IMAP Sent mailbox."""
    if not messages:
        return {"success": True, "appended": 0, "folder": None, "error": None}

    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(
        None,
        append_messages_to_imap_sync,
        credentials,
        messages,
        timeout,
    )


__all__ = [
    "COMMON_SENT_CANDIDATES",
    "append_messages_to_imap_sync",
    "append_sent_messages_to_imap",
    "append_single_message",
    "create_mailbox_client",
    "get_candidate_sent_folders",
    "get_fallback_sent_folder",
    "resolve_imap_sent_folder",
]
