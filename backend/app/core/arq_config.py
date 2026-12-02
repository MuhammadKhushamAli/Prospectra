"""ARQ and Redis configuration, connection pool management, job status tracking, and webhook dispatch."""

from __future__ import annotations

from typing import Any

from arq.connections import ArqRedis, RedisSettings, create_pool
from arq.jobs import Job, JobStatus

from app.core.helpers.arq_helpers import (
    build_redis_settings_from_env,
    deserialize_job_status_record,
    post_webhook_payload,
    serialize_job_status_record,
)
from app.core.logging_config import get_node_logger
from app.models.job_models import JobWebhookPayload
from app.utils.constants.arq_constants import (
    ARQ_JOB_TIMEOUT_SECONDS,
    ARQ_KEEP_RESULT_SECONDS,
    ARQ_MAX_JOBS,
    ARQ_QUEUE_NAME,
    BACKEND_INTERNAL_URL,
    JOB_STATUS_PREFIX,
    ORG_VERIFY_COOLDOWN_PREFIX,
    ORG_VERIFY_COOLDOWN_SECONDS,
    USER_ACTIVE_SEARCH_PREFIX,
    WEBHOOK_JOB_STATUS_PATH,
)
from app.utils.helpers.time_helpers import unix_now

logger = get_node_logger("arq_worker")

_arq_pool: ArqRedis | None = None


def get_redis_settings() -> RedisSettings:
    """Build ARQ RedisSettings from environment variables."""
    return build_redis_settings_from_env()


async def get_arq_pool() -> ArqRedis | None:
    """Return a shared ArqRedis connection pool, or None if Redis is unreachable."""
    global _arq_pool
    if _arq_pool is not None:
        try:
            await _arq_pool.ping()
            return _arq_pool
        except Exception:
            _arq_pool = None

    try:
        _arq_pool = await create_pool(
            get_redis_settings(),
            default_queue_name=ARQ_QUEUE_NAME,
        )
        await _arq_pool.ping()
        return _arq_pool
    except Exception as exc:
        logger.error(f"[ARQ] Redis connection unavailable ({exc}).")
        _arq_pool = None
        return None


async def close_arq_pool() -> None:
    """Close the global ArqRedis connection pool on shutdown."""
    global _arq_pool
    if _arq_pool is not None:
        try:
            await _arq_pool.aclose()
        except Exception:
            pass
        _arq_pool = None


async def update_job_status(
    job_id: str,
    task_name: str,
    status: str,
    error: str | None = None,
    redis_conn: Any | None = None,
) -> None:
    """Mark a job's status in Redis ('queued', 'in_progress', 'done', 'not_done', 'failed')."""
    pool = redis_conn or await get_arq_pool()
    if pool is None:
        return
    try:
        await pool.setex(
            f"{JOB_STATUS_PREFIX}{job_id}",
            ARQ_KEEP_RESULT_SECONDS,
            serialize_job_status_record(job_id, task_name, status, error),
        )
    except Exception as exc:
        logger.error(f"[ARQ] Failed to update job status for {job_id}: {exc}")


async def trigger_job_webhook(
    job_id: str,
    task_name: str,
    org_id: str,
    status: str,
    message: str,
    user_id: str | None = None,
    company_id: str | None = None,
    email_id: str | None = None,
    reply_count: int | None = None,
    reply_from: str | None = None,
    reply_subject: str | None = None,
    reply_snippet: str | None = None,
    replied_at: str | None = None,
    replies: list[dict[str, Any]] | None = None,
    error: str | None = None,
    domain_verified: bool | None = None,
    email_verified: bool | None = None,
    domain_error: str | None = None,
    email_error: str | None = None,
    verification_code: str | None = None,
) -> None:
    """Send a job lifecycle webhook event ('started', 'done', 'failed') to the backend webhook endpoint."""
    webhook = JobWebhookPayload(
        job_id=job_id,
        task_name=task_name,
        org_id=org_id,
        user_id=user_id,
        company_id=company_id,
        email_id=email_id,
        reply_count=reply_count,
        reply_from=reply_from,
        reply_subject=reply_subject,
        reply_snippet=reply_snippet,
        replied_at=replied_at,
        replies=replies,
        status=status,
        message=message,
        error=error,
        domain_verified=domain_verified,
        email_verified=email_verified,
        domain_error=domain_error,
        email_error=email_error,
        verification_code=verification_code,
        timestamp=unix_now(),
    )
    try:
        await post_webhook_payload(webhook.to_dict())
    except Exception as exc:
        logger.error(f"[ARQ WEBHOOK] Could not POST webhook for job {job_id}: {exc}")


async def get_job_status(job_id: str) -> dict[str, Any]:
    """Fetch an ARQ job's status ('queued', 'in_progress', 'done', 'not_done', 'failed') from Redis."""
    pool = await get_arq_pool()
    if pool is None:
        return {
            "job_id": job_id,
            "status": "redis_unavailable",
        }

    try:
        raw_status = await pool.get(f"{JOB_STATUS_PREFIX}{job_id}")
        if raw_status:
            return deserialize_job_status_record(raw_status)
    except Exception:
        pass

    job = Job(job_id=job_id, redis=pool, _queue_name=ARQ_QUEUE_NAME)
    try:
        arq_status = await job.status()
        status_str = arq_status.value if isinstance(arq_status, JobStatus) else str(arq_status)
        if status_str == JobStatus.complete.value:
            res = await job.result(timeout=1.0)
            status_str = res if isinstance(res, str) else "done"
    except Exception:
        status_str = "not_found"

    return {
        "job_id": job_id,
        "status": status_str,
    }


async def enqueue_arq_job(
    function_name: str,
    *args: Any,
    job_id: str | None = None,
    **kwargs: Any,
) -> str | None:
    """Enqueue a task onto the ARQ Redis queue and mark its status as 'queued' in Redis."""
    pool = await get_arq_pool()
    if pool is None:
        return None

    try:
        job = await pool.enqueue_job(
            function_name,
            *args,
            _job_id=job_id,
            _queue_name=ARQ_QUEUE_NAME,
            **kwargs,
        )
        effective_id = job.job_id if job is not None else job_id
        if not effective_id:
            return None

        await update_job_status(
            job_id=effective_id,
            task_name=function_name,
            status="queued",
            redis_conn=pool,
        )
        return effective_id
    except Exception as exc:
        logger.error(f"[ARQ] Enqueue error for {function_name}: {exc}")
        return None


_TERMINAL_LOCK_STATUSES = {"done", "failed", "not_done", "cancelled", "timeout", "error"}


def _user_search_lock_key(user_id: str) -> str:
    return f"{USER_ACTIVE_SEARCH_PREFIX}{user_id.strip()}"


async def get_user_active_search_job(
    user_id: str,
    redis_conn: Any | None = None,
) -> str | None:
    """Return the active search job_id for a specific user, or None if idle."""
    if not user_id or not user_id.strip():
        return None
    pool = redis_conn or await get_arq_pool()
    if pool is None:
        return None
    try:
        raw = await pool.get(_user_search_lock_key(user_id))
        if not raw:
            return None
        return raw.decode("utf-8") if isinstance(raw, bytes) else str(raw)
    except Exception:
        return None


async def acquire_user_search_lock(
    user_id: str,
    job_id: str | None = None,
    redis_conn: Any | None = None,
) -> tuple[bool, str | None]:
    """Atomically acquire a per-user active search lock in Redis (strictly user-level, never org-level).

    Returns `(True, None)` if acquired, or `(False, active_job_id)` if another search
    is already queued or running for this user. Automatically clears stale locks whose
    tracked job has already reached a terminal status.
    """
    if not user_id or not user_id.strip():
        return True, None
    pool = redis_conn or await get_arq_pool()
    if pool is None:
        return True, None

    key = _user_search_lock_key(user_id)
    lock_val = (job_id or "pending").strip()
    ttl = max(120, ARQ_JOB_TIMEOUT_SECONDS + 60)

    try:
        acquired = await pool.set(key, lock_val, ex=ttl, nx=True)
        if acquired:
            return True, None

        existing_raw = await pool.get(key)
        existing_id = (
            existing_raw.decode("utf-8")
            if isinstance(existing_raw, bytes)
            else (str(existing_raw) if existing_raw else None)
        )

        # Recover automatically if the locked job already finished/failed/timed out
        if existing_id and existing_id != "pending":
            try:
                raw_status = await pool.get(f"{JOB_STATUS_PREFIX}{existing_id}")
                if raw_status:
                    parsed = deserialize_job_status_record(raw_status)
                    st = str(parsed.get("status") or "").lower()
                    if st in _TERMINAL_LOCK_STATUSES:
                        await pool.delete(key)
                        reacquired = await pool.set(key, lock_val, ex=ttl, nx=True)
                        if reacquired:
                            return True, None
            except Exception:
                pass

        return False, (None if existing_id == "pending" else existing_id)
    except Exception as exc:
        logger.warning(f"[ARQ LOCK] Could not check/acquire search lock for user {user_id}: {exc}")
        return True, None


async def set_user_search_lock_job_id(
    user_id: str,
    job_id: str,
    redis_conn: Any | None = None,
) -> None:
    """Bind the active per-user search lock to the concrete ARQ `job_id`."""
    if not user_id or not user_id.strip() or not job_id:
        return
    pool = redis_conn or await get_arq_pool()
    if pool is None:
        return
    ttl = max(120, ARQ_JOB_TIMEOUT_SECONDS + 60)
    try:
        await pool.set(_user_search_lock_key(user_id), job_id, ex=ttl)
    except Exception as exc:
        logger.warning(f"[ARQ LOCK] Failed to update search lock job_id for user {user_id}: {exc}")


async def release_user_search_lock(
    user_id: str,
    job_id: str | None = None,
    redis_conn: Any | None = None,
) -> None:
    """Release the per-user active search lock if owned by `job_id` (or unconditionally when `job_id` is None)."""
    if not user_id or not user_id.strip():
        return
    pool = redis_conn or await get_arq_pool()
    if pool is None:
        return
    key = _user_search_lock_key(user_id)
    try:
        if job_id:
            current_raw = await pool.get(key)
            current_val = (
                current_raw.decode("utf-8")
                if isinstance(current_raw, bytes)
                else (str(current_raw) if current_raw else None)
            )
            if current_val and current_val not in (job_id, "pending"):
                return
        await pool.delete(key)
    except Exception as exc:
        logger.warning(f"[ARQ LOCK] Failed to release search lock for user {user_id}: {exc}")


async def acquire_org_verify_cooldown(
    org_id: str,
    ttl_seconds: int = ORG_VERIFY_COOLDOWN_SECONDS,
    force: bool = False,
    redis_conn: Any | None = None,
) -> bool:
    """Acquire a short per-org cooldown before running live DNS/SMTP re-verification.

    Returns True when a new check should run, or False if checked within `ttl_seconds`
    (unless `force=True`). If Redis is unavailable, returns True so fallback execution runs.
    """
    if not org_id or not org_id.strip():
        return False
    pool = redis_conn or await get_arq_pool()
    if pool is None:
        return True

    key = f"{ORG_VERIFY_COOLDOWN_PREFIX}{org_id.strip()}"
    ttl = max(5, int(ttl_seconds))
    try:
        if force:
            await pool.set(key, "1", ex=ttl)
            return True
        acquired = await pool.set(key, "1", ex=ttl, nx=True)
        return bool(acquired)
    except Exception as exc:
        logger.warning(f"[ARQ COOLDOWN] Failed checking verify cooldown for org {org_id}: {exc}")
        return True


__all__ = [
    "ARQ_JOB_TIMEOUT_SECONDS",
    "ARQ_KEEP_RESULT_SECONDS",
    "ARQ_MAX_JOBS",
    "ARQ_QUEUE_NAME",
    "BACKEND_INTERNAL_URL",
    "JOB_STATUS_PREFIX",
    "ORG_VERIFY_COOLDOWN_PREFIX",
    "ORG_VERIFY_COOLDOWN_SECONDS",
    "USER_ACTIVE_SEARCH_PREFIX",
    "WEBHOOK_JOB_STATUS_PATH",
    "acquire_org_verify_cooldown",
    "acquire_user_search_lock",
    "close_arq_pool",
    "enqueue_arq_job",
    "get_arq_pool",
    "get_job_status",
    "get_redis_settings",
    "get_user_active_search_job",
    "release_user_search_lock",
    "set_user_search_lock_job_id",
    "trigger_job_webhook",
    "update_job_status",
]
