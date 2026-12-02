"""FastAPI entrypoint for the Prospectra backend."""

from contextlib import asynccontextmanager
import time

from dotenv import load_dotenv

load_dotenv()

from app.core.logging_config import get_node_logger, setup_colored_logging  # noqa: E402
setup_colored_logging()

from fastapi import FastAPI, Request  # noqa: E402

from app.api.routes.company_search import router as company_search_router  # noqa: E402
from app.api.routes.domain import router as domain_router  # noqa: E402
from app.api.routes.jobs import router as jobs_router  # noqa: E402
from app.api.routes.org_admin import router as org_admin_router  # noqa: E402
from app.api.routes.outreach import router as outreach_router  # noqa: E402
from app.api.routes.reputation import router as reputation_router  # noqa: E402
from app.api.routes.write_email import router as write_email_router  # noqa: E402
from app.core.arq_config import close_arq_pool, get_arq_pool  # noqa: E402

request_logger = get_node_logger("arq_worker")

_ROUTE_PURPOSES: tuple[tuple[str, str], ...] = (
    ("/api/v1/search-company", "Company Search"),
    ("/api/v1/company-status", "Company Approval / Rejection"),
    ("/api/v1/write-email", "AI Outreach Email Generation"),
    ("/api/v1/send-email", "Send Outreach Email"),
    ("/api/v1/check-replies", "Check Email Replies"),
    ("/api/v1/verify-domain", "Domain DNS Verification"),
    ("/api/v1/verify-email", "Sender Email SMTP/IMAP Verification"),
    ("/api/v1/domain-status", "Domain Verification Status"),
    ("/api/v1/email-providers", "Email Providers Lookup"),
    ("/api/v1/org-verification/", "Organization Verification Health"),
    ("/api/v1/reputation/", "Domain Reputation & Daily Email Quota"),
    ("/api/v1/webhooks/job-status", "ARQ Worker Job Status Webhook"),
    ("/api/v1/jobs/", "Check Background Job Status"),
    ("/api/v1/orgs/", "Organization / Team Management"),
)


def _describe_request_purpose(path: str) -> str:
    """Return a readable label describing what an incoming API request is for."""
    for prefix, label in _ROUTE_PURPOSES:
        if path == prefix or path.startswith(prefix):
            return label
    return "API Request"


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Initialize ARQ Redis pool on startup; close pool on shutdown."""
    request_logger.banner("[PROSPECTRA API] Server started and ready to accept requests")
    await get_arq_pool()
    yield
    await close_arq_pool()


app = FastAPI(title="Prospectra", lifespan=lifespan)


@app.middleware("http")
async def log_incoming_requests(request: Request, call_next):
    """Log every incoming HTTP request and its response clearly separated for Docker Desktop."""
    method = request.method
    path = request.url.path
    query = f"?{request.url.query}" if request.url.query else ""
    client_host = request.client.host if request.client else "unknown"
    purpose = _describe_request_purpose(path)
    start_ts = time.perf_counter()

    request_logger.section(
        f"[API REQUEST] Incoming {method} {path}{query}",
        [
            f"Purpose : {purpose}",
            f"Client  : {client_host}",
        ],
    )

    try:
        response = await call_next(request)
    except Exception as exc:
        elapsed_ms = (time.perf_counter() - start_ts) * 1000.0
        request_logger.error(
            f"[API RESPONSE] {method} {path} -> 500 ERROR ({elapsed_ms:.1f}ms) | {purpose}: {exc}",
            exc=exc,
        )
        raise

    elapsed_ms = (time.perf_counter() - start_ts) * 1000.0
    status_code = response.status_code
    summary = f"[API RESPONSE] {method} {path} -> {status_code} ({elapsed_ms:.1f}ms) | {purpose}"
    if status_code >= 500:
        request_logger.error(summary)
    elif status_code >= 400:
        request_logger.warning(summary)
    else:
        request_logger.success(summary)

    return response


app.include_router(company_search_router, prefix="/api/v1")
app.include_router(write_email_router, prefix="/api/v1")
app.include_router(domain_router, prefix="/api/v1")
app.include_router(jobs_router, prefix="/api/v1")
app.include_router(outreach_router, prefix="/api/v1")
app.include_router(org_admin_router, prefix="/api/v1")
app.include_router(reputation_router, prefix="/api/v1")