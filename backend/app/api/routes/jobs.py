"""Webhook and WebSocket routes for pushing ARQ job lifecycle events ('started', 'done', 'failed') to the frontend."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

from app.api.routes.helpers.jobs_helpers import (
    _ORG_WEBHOOK_CLIENTS,
    broadcast_job_webhook,
    replay_recent_terminal_events,
)
from app.core.arq_config import get_job_status
from app.core.logging_config import get_node_logger
from app.services.supabase import get_supabase_client
from app.utils.constants.db_tables import USER_FCM_TOKENS_TABLE
from app.utils.helpers.time_helpers import utc_now_iso

router = APIRouter()
ws_logger = get_node_logger("arq_worker")


class JobWebhookPayload(BaseModel):
    job_id: str
    task_name: str
    org_id: str
    status: str  # "started" | "done" | "failed" | "not_done"
    message: str
    user_id: str | None = None
    company_id: str | None = None
    email_id: str | None = None
    reply_count: int | None = None
    reply_from: str | None = None
    reply_subject: str | None = None
    reply_snippet: str | None = None
    replied_at: str | None = None
    replies: list[dict[str, Any]] | None = None
    error: str | None = None
    domain_verified: bool | None = None
    email_verified: bool | None = None
    domain_error: str | None = None
    email_error: str | None = None
    verification_code: str | None = None
    timestamp: float | None = None


class FcmTokenRegisterRequest(BaseModel):
    token: str
    org_id: str
    fcm_token: str
    platform: str = "android"


class FcmTokenUnregisterRequest(BaseModel):
    token: str
    org_id: str
    fcm_token: str


@router.post("/notifications/fcm-token")
async def register_fcm_token(body: FcmTokenRegisterRequest):
    """Register or refresh a user's native FCM device token for backend push notifications."""
    from app.api.auth import authorize_org_member

    user_id = await authorize_org_member(body.token, body.org_id, require_verified=False)
    clean_fcm = (body.fcm_token or "").strip()
    if not clean_fcm:
        raise HTTPException(status_code=400, detail="fcm_token is required")

    supabase = await get_supabase_client()
    await (
        supabase.table(USER_FCM_TOKENS_TABLE)
        .upsert(
            {
                "user_id": user_id,
                "org_id": body.org_id,
                "fcm_token": clean_fcm,
                "platform": (body.platform or "android").strip().lower(),
                "updated_at": utc_now_iso(),
            },
            on_conflict="user_id,fcm_token",
        )
        .execute()
    )
    return {"status": "registered", "org_id": body.org_id, "user_id": user_id}


@router.post("/notifications/fcm-token/unregister")
async def unregister_fcm_token(body: FcmTokenUnregisterRequest):
    """Remove a device's FCM token on sign-out."""
    from app.api.auth import authorize_org_member

    user_id = await authorize_org_member(body.token, body.org_id, require_verified=False)
    clean_fcm = (body.fcm_token or "").strip()
    if not clean_fcm:
        return {"status": "ignored"}

    supabase = await get_supabase_client()
    await (
        supabase.table(USER_FCM_TOKENS_TABLE)
        .delete()
        .eq("user_id", user_id)
        .eq("fcm_token", clean_fcm)
        .execute()
    )
    return {"status": "unregistered"}


@router.post("/webhooks/job-status")
async def receive_job_webhook(body: JobWebhookPayload):
    """Webhook endpoint invoked by the ARQ worker when a job changes status."""
    payload = body.model_dump()
    delivered = await broadcast_job_webhook(payload)
    return {
        "status": "hooked",
        "delivered_clients": delivered,
        "job_id": body.job_id,
        "job_status": body.status,
    }


@router.websocket("/ws/webhooks/{org_id}")
async def frontend_webhook_socket(websocket: WebSocket, org_id: str):
    """Real-time webhook stream for the frontend app."""
    await websocket.accept()
    _ORG_WEBHOOK_CLIENTS[org_id].add(websocket)
    ws_logger.info(
        f"[WS CONNECT] Frontend connected to /api/v1/ws/webhooks/{org_id} (active clients: {len(_ORG_WEBHOOK_CLIENTS[org_id])})"
    )
    try:
        await replay_recent_terminal_events(websocket, org_id)
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        _ORG_WEBHOOK_CLIENTS[org_id].discard(websocket)
        ws_logger.info(
            f"[WS DISCONNECT] Frontend disconnected from /api/v1/ws/webhooks/{org_id} (active clients: {len(_ORG_WEBHOOK_CLIENTS[org_id])})"
        )


@router.get("/jobs/{job_id}")
async def get_job_result(job_id: str):
    """Retrieve the current status ('queued', 'in_progress', 'done', 'not_done') of an ARQ job in Redis."""
    if not job_id or not job_id.strip():
        raise HTTPException(status_code=400, detail="job_id is required")

    job_info = await get_job_status(job_id.strip())
    if job_info.get("status") == "not_found":
        raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found in Redis")

    return job_info


__all__ = [
    "JobWebhookPayload",
    "_ORG_WEBHOOK_CLIENTS",
    "broadcast_job_webhook",
    "frontend_webhook_socket",
    "get_job_result",
    "receive_job_webhook",
    "router",
]
