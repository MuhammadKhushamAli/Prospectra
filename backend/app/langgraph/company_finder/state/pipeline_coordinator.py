"""Thread-safe shared coordinator updated by every per-industry discovery worker thread."""

from __future__ import annotations

from dataclasses import dataclass, field
import re
import threading
import time
from typing import Any, Dict, Iterable, List, Optional, Set

from app.models.company import Company
from app.services.reacher import ReacherResult
from app.utils.constants.prospecting_constants import REACHER_ACCEPT_MX_ON_SMTP_TIMEOUT


def normalize_query_key(query: str, page: int, country: Optional[str] = None) -> str:
    """Canonical deduplication key for a SearXNG search execution."""
    clean_q = re.sub(r"\s+", " ", (query or "").strip().lower())
    clean_c = (country or "").strip().lower()
    return f"{clean_q}|p={int(page)}|c={clean_c}"


@dataclass
class PipelineCoordinator:
    """Shared thread-safe state mutated by all per-industry threads and evaluated by the main thread."""

    threshold: int
    initial_pending: int = 0
    seen_domains: Set[str] = field(default_factory=set)
    executed_queries: Set[str] = field(default_factory=set)
    verified_email_cache: Dict[str, ReacherResult] = field(default_factory=dict)

    stored_companies: List[Company] = field(default_factory=list)
    stored_domains: Set[str] = field(default_factory=set)
    per_industry_feedback: Dict[str, List[str]] = field(default_factory=dict)
    per_industry_previous_queries: Dict[str, List[str]] = field(default_factory=dict)
    errors: List[str] = field(default_factory=list)

    total_raw_results: int = 0
    total_claimed_domains: int = 0
    total_scraped: int = 0
    total_verified: int = 0
    total_jobs_rejected: int = 0
    total_blocked_urls: int = 0
    total_prompts_executed: int = 0

    fatal_error: Optional[BaseException] = None
    deadline_monotonic: Optional[float] = None
    stop_event: threading.Event = field(default_factory=threading.Event)
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def __post_init__(self) -> None:
        self.seen_domains = {d.strip().lower() for d in self.seen_domains if isinstance(d, str) and d.strip()}

    @property
    def accepted_this_run(self) -> int:
        with self._lock:
            return len(self.stored_companies)

    @property
    def total_pending_estimate(self) -> int:
        with self._lock:
            return self.initial_pending + len(self.stored_companies)

    def remaining_slots(self) -> int:
        with self._lock:
            return max(0, self.threshold - (self.initial_pending + len(self.stored_companies)))

    def is_threshold_met(self) -> bool:
        with self._lock:
            return (self.initial_pending + len(self.stored_companies)) >= self.threshold

    def is_deadline_exceeded(self) -> bool:
        if self.deadline_monotonic is None:
            return False
        return time.monotonic() >= self.deadline_monotonic

    def should_stop(self) -> bool:
        """Return True ONLY for fatal errors, cancellation, or timeout deadline — never for pending threshold.

        Pending threshold evaluation is strictly performed by the main thread after all industry threads join.
        """
        if self.stop_event.is_set():
            return True
        if self.is_deadline_exceeded():
            self.stop_event.set()
            return True
        with self._lock:
            if self.fatal_error is not None:
                self.stop_event.set()
                return True
        return False

    def request_stop(self) -> None:
        self.stop_event.set()

    def claim_query(self, query: str, page: int, country: Optional[str] = None) -> bool:
        """Atomically record a search query execution; return False if already executed."""
        key = normalize_query_key(query, page, country)
        with self._lock:
            if key in self.executed_queries:
                return False
            self.executed_queries.add(key)
            self.total_prompts_executed += 1
            return True

    def is_query_executed(self, query: str, page: int, country: Optional[str] = None) -> bool:
        key = normalize_query_key(query, page, country)
        with self._lock:
            return key in self.executed_queries

    def record_previous_industry_query(self, industry: str, query: str) -> None:
        clean_ind = (industry or "").strip()
        clean_q = (query or "").strip()
        if not clean_ind or not clean_q:
            return
        with self._lock:
            bucket = self.per_industry_previous_queries.setdefault(clean_ind, [])
            if clean_q not in bucket:
                bucket.append(clean_q)

    def get_previous_industry_queries(self, industry: str) -> List[str]:
        with self._lock:
            return list(self.per_industry_previous_queries.get((industry or "").strip(), []))

    def get_industry_feedback(self, industry: str) -> List[str]:
        with self._lock:
            return list(self.per_industry_feedback.get((industry or "").strip(), []))

    def record_industry_feedback(self, industry: str, rejections: Iterable[str]) -> None:
        clean_ind = (industry or "").strip()
        if not clean_ind:
            return
        with self._lock:
            bucket = self.per_industry_feedback.setdefault(clean_ind, [])
            for item in rejections:
                msg = (item or "").strip()
                if msg and msg not in bucket:
                    bucket.append(msg)
            # Keep most recent 20 feedback entries per industry so LLM prompts stay concise
            if len(bucket) > 20:
                del bucket[:-20]

    def claim_unseen_domains(self, domains: Iterable[str]) -> Set[str]:
        """Atomically mark unseen domains as claimed and return only the newly claimed subset."""
        claimed: Set[str] = set()
        with self._lock:
            for raw in domains:
                dom = (raw or "").strip().lower()
                if dom and dom not in self.seen_domains:
                    self.seen_domains.add(dom)
                    claimed.add(dom)
            self.total_claimed_domains += len(claimed)
        return claimed

    def get_seen_domains_snapshot(self) -> Set[str]:
        with self._lock:
            return set(self.seen_domains)

    def record_search_metrics(
        self,
        *,
        raw_results: int = 0,
        jobs_rejected: int = 0,
        blocked_urls: int = 0,
        scraped: int = 0,
        verified: int = 0,
    ) -> None:
        with self._lock:
            self.total_raw_results += int(raw_results)
            self.total_jobs_rejected += int(jobs_rejected)
            self.total_blocked_urls += int(blocked_urls)
            self.total_scraped += int(scraped)
            self.total_verified += int(verified)

    def get_cached_email(self, email: str) -> Optional[ReacherResult]:
        clean = (email or "").strip().lower()
        with self._lock:
            return self.verified_email_cache.get(clean)

    def snapshot_email_cache(self) -> Dict[str, ReacherResult]:
        with self._lock:
            return dict(self.verified_email_cache)

    def cache_email_results(self, results: Dict[str, ReacherResult]) -> None:
        if not results:
            return
        with self._lock:
            for email_addr, res in results.items():
                clean = (email_addr or "").strip().lower()
                if clean:
                    self.verified_email_cache[clean] = res

    def assess_global_port_25_block(
        self,
        min_distinct_domains: int = 3,
        allow_mx_fallback: Optional[bool] = None,
    ) -> bool:
        """Return True ONLY when no email anywhere returned a live SMTP or MX-fallback verdict and >= min_distinct_domains returned bare 'unknown'."""
        mx_fallback_enabled = (
            allow_mx_fallback
            if allow_mx_fallback is not None
            else REACHER_ACCEPT_MX_ON_SMTP_TIMEOUT
        )
        with self._lock:
            if not self.verified_email_cache:
                return False
            unknown_domains: Set[str] = set()
            for email_addr, res in self.verified_email_cache.items():
                if res.is_reachable != "unknown":
                    # At least one email got 'safe', 'risky', or 'invalid' -> Port 25 is proven open!
                    return False
                if mx_fallback_enabled and res.accepts_mail is True:
                    # Reacher is healthy and confirmed live DNS MX records; SMTP timeout is handled by Path 1 MX fallback
                    return False
                _, _, dom = email_addr.partition("@")
                if dom:
                    unknown_domains.add(dom)
            return len(unknown_domains) >= max(1, int(min_distinct_domains))

    def sync_live_pending(self, live_pending: int) -> None:
        """Reconcile coordinator baseline against live DB pending count on the main thread between rounds."""
        with self._lock:
            stored_count = len(self.stored_companies)
            self.initial_pending = max(0, int(live_pending) - stored_count)

    def reserve_accepted_companies(self, candidates: List[Company]) -> List[Company]:
        """Atomically record deduplicated accepted companies on the shared coordinator BEFORE DB upsert.

        Worker threads do NOT stop or truncate on pending threshold; every thread finishes its prompts
        and updates the shared accepted count for the main thread to evaluate after joining all threads.
        """
        if not candidates:
            return []
        reserved: List[Company] = []
        with self._lock:
            for comp in candidates:
                dom = (comp.domain or "").strip().lower()
                if not dom or dom in self.stored_domains:
                    continue
                self.stored_domains.add(dom)
                self.stored_companies.append(comp)
                reserved.append(comp)
        return reserved

    def release_unpersisted_companies(self, failed_companies: List[Company]) -> None:
        """Roll back recorded companies if a DB upsert failed so the shared accepted count stays exact."""
        if not failed_companies:
            return
        failed_domains = {(c.domain or "").strip().lower() for c in failed_companies if c.domain}
        with self._lock:
            self.stored_companies = [
                c for c in self.stored_companies if (c.domain or "").strip().lower() not in failed_domains
            ]
            self.stored_domains.difference_update(failed_domains)

    def record_error(self, message: str) -> None:
        clean = (message or "").strip()
        if not clean:
            return
        with self._lock:
            if clean not in self.errors:
                self.errors.append(clean)

    def record_fatal_error(self, exc: BaseException) -> None:
        with self._lock:
            if self.fatal_error is None:
                self.fatal_error = exc
            msg = str(exc).strip()
            if msg and msg not in self.errors:
                self.errors.append(msg)
        self.stop_event.set()

    def snapshot_stats(self) -> Dict[str, Any]:
        with self._lock:
            total_verified = self.total_verified
            accepted = len(self.stored_companies)
            denom = max(self.total_claimed_domains, total_verified, 1) if self.total_raw_results > 0 else 0
            success_rate = round(accepted / denom, 4) if denom > 0 else 0.0
            return {
                "searched": self.total_raw_results,
                "candidates": self.total_claimed_domains,
                "scraped": self.total_scraped,
                "verified": total_verified,
                "accepted": accepted,
                "total_pending_estimate": self.initial_pending + accepted,
                "threshold": self.threshold,
                "jobs_rejected": self.total_jobs_rejected,
                "blocked": self.total_blocked_urls,
                "prompts_executed": self.total_prompts_executed,
                "success_rate": success_rate,
            }
