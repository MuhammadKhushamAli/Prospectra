"""WebSocket client registry, webhook broadcast, and payload construction helpers for job events."""

from __future__ import annotations

from collections import defaultdict
import asyncio
from typing import Any

from fastapi import WebSocket

from app.core.logging_config import get_node_logger
from app.models.job_models import JobWebhookPayload
from app.services.fcm import send_fcm_for_webhook_payload
from app.utils.helpers.time_helpers import unix_now

logger = get_node_logger("arq_worker")

# Connected frontend WebSocket clients indexed by org_id
_ORG_WEBHOOK_CLIENTS: dict[str, set[WebSocket]] = defaultdict(set)

# Recent terminal events per (org_id -> task_name -> payload) so reconnecting clients never miss a failure/timeout
_RECENT_TERMINAL_EVENTS: dict[str, dict[str, dict[str, Any]]] = defaultdict(dict)
_REPLAY_TTL_SECONDS = 180.0
_TERMINAL_STATUSES = {"done", "failed", "not_done", "cancelled", "timeout", "error"}


def build_started_webhook_payload(
    job_id: str,
    task_name: str,
    org_id: str,
    message: str,
    user_id: str | None = None,
    company_id: str | None = None,
    email_id: str | None = None,
) -> dict[str, Any]:
    """Construct a standard 'started' webhook payload dictionary via JobWebhookPayload."""
    payload = JobWebhookPayload(
        job_id=job_id,
        task_name=task_name,
        org_id=org_id,
        user_id=user_id,
        company_id=company_id,
        email_id=email_id,
        status="started",
        message=message,
        error=None,
        timestamp=unix_now(),
    )
    return payload.to_dict()


async def broadcast_job_webhook(payload: dict[str, Any]) -> int:
    """Push a job webhook event immediately to all connected frontend clients for `org_id`."""
    org_id = str(payload.get("org_id") or "")
    if not org_id:
        return 0

    task_name = str(payload.get("task_name") or "")
    user_id = str(payload.get("user_id") or "")
    event_key = (
        task_name
        if task_name == "org_verification_check"
        else (f"{task_name}:{user_id}" if user_id else task_name)
    )
    status = str(payload.get("status") or "").lower()
    if task_name:
        if task_name == "org_verification_check" and status in {"started", "done"}:
            for existing_key in list(_RECENT_TERMINAL_EVENTS[org_id].keys()):
                if existing_key == "org_verification_check" or existing_key.startswith("org_verification_check:"):
                    _RECENT_TERMINAL_EVENTS[org_id].pop(existing_key, None)
        elif status == "started":
            _RECENT_TERMINAL_EVENTS[org_id].pop(event_key, None)
        elif status in _TERMINAL_STATUSES:
            _RECENT_TERMINAL_EVENTS[org_id][event_key] = {
                **payload,
                "timestamp": payload.get("timestamp") or unix_now(),
            }

    clients = list(_ORG_WEBHOOK_CLIENTS.get(org_id, set()))
    delivered = 0
    stale: list[WebSocket] = []

    for ws in clients:
        try:
            await ws.send_json(payload)
            delivered += 1
        except Exception:
            stale.append(ws)

    for ws in stale:
        _ORG_WEBHOOK_CLIENTS[org_id].discard(ws)

    logger.info(
        f"[WEBHOOK] Dispatched task={task_name} status={status} org_id={org_id} -> {delivered} connected client(s)"
    )

    # Dispatch native FCM push notifications in background without delaying WebSocket broadcast
    try:
        asyncio.create_task(send_fcm_for_webhook_payload(dict(payload)))
    except Exception:
        pass

    return delivered


async def replay_recent_terminal_events(websocket: WebSocket, org_id: str) -> None:
    """Replay any recent terminal job webhook (e.g. failed/timeout) to a newly connected/reconnected client."""
    recent = _RECENT_TERMINAL_EVENTS.get(org_id)
    if not recent:
        return

    now = unix_now()
    expired_tasks: list[str] = []
    for task_name, payload in list(recent.items()):
        ts = float(payload.get("timestamp") or 0)
        if now - ts > _REPLAY_TTL_SECONDS:
            expired_tasks.append(task_name)
            continue
        # Replay failed/cancelled/timeout events so stuck loading states immediately recover on reconnect
        if str(payload.get("status") or "").lower() in {"failed", "not_done", "cancelled", "timeout", "error"}:
            try:
                await websocket.send_json(payload)
            except Exception:
                break

    for task_name in expired_tasks:
        recent.pop(task_name, None)
