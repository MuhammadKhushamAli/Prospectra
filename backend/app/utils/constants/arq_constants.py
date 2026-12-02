"""ARQ worker, Redis queue, and webhook constants."""

from __future__ import annotations

import os

ARQ_QUEUE_NAME: str = os.getenv("ARQ_QUEUE_NAME", "prospectra:arq:queue")
ARQ_JOB_TIMEOUT_SECONDS: int = int(os.getenv("ARQ_JOB_TIMEOUT_SECONDS", "7500"))
ARQ_KEEP_RESULT_SECONDS: int = int(os.getenv("ARQ_KEEP_RESULT_SECONDS", "86400"))
ARQ_MAX_JOBS: int = int(os.getenv("ARQ_MAX_JOBS", "10"))

BACKEND_INTERNAL_URL: str = os.getenv("BACKEND_INTERNAL_URL", "http://127.0.0.1:8000")
WEBHOOK_JOB_STATUS_PATH: str = "/api/v1/webhooks/job-status"
JOB_STATUS_PREFIX: str = "prospectra:job:status:"
USER_ACTIVE_SEARCH_PREFIX: str = "prospectra:active_search:user:"
ORG_VERIFY_COOLDOWN_PREFIX: str = "prospectra:org_verify_cooldown:"
ORG_VERIFY_COOLDOWN_SECONDS: int = int(os.getenv("ORG_VERIFY_COOLDOWN_SECONDS", "30"))
REPUTATION_CHECK_COOLDOWN_SECONDS: int = int(os.getenv("REPUTATION_CHECK_COOLDOWN_SECONDS", "60"))
SEARXNG_GLOBAL_LOCK_KEY: str = "prospectra:searxng:global_lock"
SEARXNG_LAST_SEARCH_AT_KEY: str = "prospectra:searxng:last_search_at"

DEFAULT_REDIS_HOST: str = "127.0.0.1"
DEFAULT_REDIS_PORT: int = 6379
DEFAULT_REDIS_DB: int = 0
