"""Lightweight Prometheus-compatible internal metrics without external dependencies."""

from __future__ import annotations

import re
import threading
from collections import defaultdict

DURATION_BUCKETS: tuple[float, ...] = (
    0.005,
    0.01,
    0.025,
    0.05,
    0.1,
    0.2,
    0.3,
    0.5,
    1.0,
    2.0,
    5.0,
    10.0,
)

_UUID_SEGMENT_RE = re.compile(
    r"/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)
_RESOURCE_ID_RE = re.compile(r"/resources/[0-9a-fA-F]{16,128}")


def normalize_route_label(raw_path: str) -> str:
    """Normalize URL paths into low-cardinality templates without UUIDs or tokens."""
    sanitized = _UUID_SEGMENT_RE.sub("/{id}", raw_path)
    sanitized = _RESOURCE_ID_RE.sub("/resources/{resource_id}", sanitized)
    return sanitized or "/"


def _escape_label(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


def _format_labels(labels: dict[str, str]) -> str:
    if not labels:
        return ""
    parts = [f'{k}="{_escape_label(v)}"' for k, v in sorted(labels.items())]
    return "{" + ",".join(parts) + "}"


class _HistogramSeries:
    __slots__ = ("bucket_counts", "count", "sum_value")

    def __init__(self) -> None:
        self.bucket_counts: list[int] = [0] * len(DURATION_BUCKETS)
        self.count: int = 0
        self.sum_value: float = 0.0

    def observe(self, value: float) -> None:
        clamped = max(0.0, float(value))
        self.count += 1
        self.sum_value += clamped
        for idx, upper in enumerate(DURATION_BUCKETS):
            if clamped <= upper:
                self.bucket_counts[idx] += 1


class MetricsRegistry:
    """Thread-safe Prometheus text-format registry for Dogear API, upload, search, and storage."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._http_requests: dict[tuple[str, str, str], int] = defaultdict(int)
        self._http_durations: dict[tuple[str, str], _HistogramSeries] = defaultdict(
            _HistogramSeries
        )
        self._uploads: dict[str, int] = defaultdict(int)
        self._upload_bytes: int = 0
        self._processing_jobs: dict[str, int] = defaultdict(int)
        self._processing_durations: dict[str, _HistogramSeries] = defaultdict(_HistogramSeries)
        self._search_requests: dict[str, int] = defaultdict(int)
        self._search_durations: _HistogramSeries = _HistogramSeries()
        self._storage_errors: dict[tuple[str, str], int] = defaultdict(int)

    def reset(self) -> None:
        """Clear all counters and histograms (intended for isolated unit tests)."""
        with self._lock:
            self._http_requests.clear()
            self._http_durations.clear()
            self._uploads.clear()
            self._upload_bytes = 0
            self._processing_jobs.clear()
            self._processing_durations.clear()
            self._search_requests.clear()
            self._search_durations = _HistogramSeries()
            self._storage_errors.clear()

    def observe_http(
        self,
        *,
        method: str,
        route: str,
        status_code: int,
        duration_seconds: float,
    ) -> None:
        """Record an HTTP request count by status class and latency histogram."""
        normalized_route = normalize_route_label(route)
        status_class = f"{status_code // 100}xx"
        with self._lock:
            self._http_requests[(method.upper(), normalized_route, status_class)] += 1
            self._http_durations[(method.upper(), normalized_route)].observe(duration_seconds)

    def observe_upload(self, *, outcome: str, size_bytes: int = 0) -> None:
        """Record upload outcome counter and accepted bytes."""
        with self._lock:
            self._uploads[outcome] += 1
            if size_bytes > 0:
                self._upload_bytes += size_bytes

    def observe_processing(self, *, status_label: str, duration_seconds: float) -> None:
        """Record background document processing completion status and duration."""
        with self._lock:
            self._processing_jobs[status_label] += 1
            self._processing_durations[status_label].observe(duration_seconds)

    def observe_search(self, *, outcome: str, duration_seconds: float) -> None:
        """Record in-book ParadeDB search count and latency."""
        with self._lock:
            self._search_requests[outcome] += 1
            self._search_durations.observe(duration_seconds)

    def observe_storage_error(self, *, backend: str, operation: str) -> None:
        """Record storage backend operation error without exposing content or keys."""
        with self._lock:
            self._storage_errors[(backend, operation)] += 1

    def render_prometheus(self) -> str:
        """Serialize all registered metrics in Prometheus text exposition format 0.0.4."""
        lines: list[str] = []
        with self._lock:
            lines.extend(
                [
                    "# HELP dogear_http_requests_total Total HTTP requests by route and status.",
                    "# TYPE dogear_http_requests_total counter",
                ]
            )
            for (method, route, status_class), count in sorted(self._http_requests.items()):
                labels = _format_labels(
                    {"method": method, "route": route, "status_class": status_class}
                )
                lines.append(f"dogear_http_requests_total{labels} {count}")

            lines.extend(
                [
                    "# HELP dogear_http_request_duration_seconds HTTP request latency in seconds.",
                    "# TYPE dogear_http_request_duration_seconds histogram",
                ]
            )
            for (method, route), hist in sorted(self._http_durations.items()):
                base = {"method": method, "route": route}
                for upper, bucket_count in zip(DURATION_BUCKETS, hist.bucket_counts, strict=True):
                    lines.append(
                        f"dogear_http_request_duration_seconds_bucket"
                        f"{_format_labels({**base, 'le': str(upper)})} {bucket_count}"
                    )
                lines.append(
                    f"dogear_http_request_duration_seconds_bucket"
                    f"{_format_labels({**base, 'le': '+Inf'})} {hist.count}"
                )
                lines.append(
                    f"dogear_http_request_duration_seconds_sum"
                    f"{_format_labels(base)} {hist.sum_value:.6f}"
                )
                lines.append(
                    f"dogear_http_request_duration_seconds_count{_format_labels(base)} {hist.count}"
                )

            lines.extend(
                [
                    "# HELP dogear_uploads_total Upload outcomes recorded across requests.",
                    "# TYPE dogear_uploads_total counter",
                ]
            )
            for outcome, count in sorted(self._uploads.items()):
                lines.append(f"dogear_uploads_total{_format_labels({'outcome': outcome})} {count}")

            lines.extend(
                [
                    "# HELP dogear_upload_bytes_total Total uploaded bytes accepted or staged.",
                    "# TYPE dogear_upload_bytes_total counter",
                    f"dogear_upload_bytes_total {self._upload_bytes}",
                    "# HELP dogear_processing_jobs_total Document processing completions.",
                    "# TYPE dogear_processing_jobs_total counter",
                ]
            )
            for status_label, count in sorted(self._processing_jobs.items()):
                lines.append(
                    f"dogear_processing_jobs_total"
                    f"{_format_labels({'status': status_label})} {count}"
                )

            lines.extend(
                [
                    "# HELP dogear_processing_duration_seconds Document processing duration.",
                    "# TYPE dogear_processing_duration_seconds histogram",
                ]
            )
            for status_label, hist in sorted(self._processing_durations.items()):
                base = {"status": status_label}
                for upper, bucket_count in zip(DURATION_BUCKETS, hist.bucket_counts, strict=True):
                    lines.append(
                        f"dogear_processing_duration_seconds_bucket"
                        f"{_format_labels({**base, 'le': str(upper)})} {bucket_count}"
                    )
                lines.append(
                    f"dogear_processing_duration_seconds_bucket"
                    f"{_format_labels({**base, 'le': '+Inf'})} {hist.count}"
                )
                lines.append(
                    f"dogear_processing_duration_seconds_sum"
                    f"{_format_labels(base)} {hist.sum_value:.6f}"
                )
                lines.append(
                    f"dogear_processing_duration_seconds_count{_format_labels(base)} {hist.count}"
                )

            lines.extend(
                [
                    "# HELP dogear_search_requests_total In-book search requests by outcome.",
                    "# TYPE dogear_search_requests_total counter",
                ]
            )
            for outcome, count in sorted(self._search_requests.items()):
                lines.append(
                    f"dogear_search_requests_total{_format_labels({'outcome': outcome})} {count}"
                )

            lines.extend(
                [
                    "# HELP dogear_search_duration_seconds In-book search latency in seconds.",
                    "# TYPE dogear_search_duration_seconds histogram",
                ]
            )
            for upper, bucket_count in zip(
                DURATION_BUCKETS, self._search_durations.bucket_counts, strict=True
            ):
                lines.append(
                    f"dogear_search_duration_seconds_bucket"
                    f"{_format_labels({'le': str(upper)})} {bucket_count}"
                )
            lines.append(
                f"dogear_search_duration_seconds_bucket"
                f"{_format_labels({'le': '+Inf'})} {self._search_durations.count}"
            )
            lines.append(
                f"dogear_search_duration_seconds_sum {self._search_durations.sum_value:.6f}"
            )
            lines.append(f"dogear_search_duration_seconds_count {self._search_durations.count}")

            lines.extend(
                [
                    "# HELP dogear_storage_errors_total Storage I/O errors by backend.",
                    "# TYPE dogear_storage_errors_total counter",
                ]
            )
            for (backend, operation), count in sorted(self._storage_errors.items()):
                lines.append(
                    f"dogear_storage_errors_total"
                    f"{_format_labels({'backend': backend, 'operation': operation})} {count}"
                )

        return "\n".join(lines) + "\n"


METRICS = MetricsRegistry()
