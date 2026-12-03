from typing import Any

import httpx

_VALID_RUN_MODES = frozenset({"cloud", "local_catchup"})


def _serialize_item(item: Any) -> dict[str, Any]:
    if hasattr(item, "to_ingest_dict") and callable(item.to_ingest_dict):
        return item.to_ingest_dict()
    if isinstance(item, dict):
        return item
    raise TypeError(f"Expected dict or ingest-serializable object, got {type(item).__name__}")


class WorkerClient:
    """Bearer-authenticated HTTP client for Cloudflare Worker /api/internal/* endpoints."""

    def __init__(
        self,
        base_url: str,
        token: str,
        *,
        timeout: float = 30.0,
        client: httpx.Client | None = None,
    ) -> None:
        cleaned_url = (base_url or "").strip().rstrip("/")
        cleaned_token = (token or "").strip()
        if not cleaned_url:
            raise ValueError("WORKER_BASE_URL must be a non-empty URL")
        if not cleaned_token:
            raise ValueError("INTERNAL_API_TOKEN must be a non-empty token")

        self.base_url = cleaned_url
        self.token = cleaned_token
        self._owns_client = client is None
        self._http = client or httpx.Client(timeout=timeout, follow_redirects=False)

    def __enter__(self) -> "WorkerClient":
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def close(self) -> None:
        """Close the underlying httpx.Client if created by this instance."""
        if self._owns_client:
            self._http.close()

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
        }

    def _request_json(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, str] | None = None,
        json_body: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        resp = self._http.request(
            method,
            f"{self.base_url}{path}",
            headers=self._headers(),
            params=params,
            json=json_body,
        )
        resp.raise_for_status()
        data = resp.json()
        return data if isinstance(data, dict) else {}

    def get_sources(self, run_date: str | None = None) -> dict[str, Any]:
        """Fetch active roles, active sources, and seen fingerprint hashes."""
        params = {"date": run_date} if run_date else None
        return self._request_json("GET", "/api/internal/sources", params=params)

    def post_seed(
        self,
        roles: list[dict[str, Any]],
        sources: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """Upsert universal roles and sources_registry entries in Worker D1."""
        return self._request_json(
            "POST",
            "/api/internal/seed",
            json_body={"roles": list(roles), "sources": list(sources)},
        )

    def post_ingest(
        self,
        run_date: str,
        run_mode: str,
        jobs: list[Any],
        source_logs: list[Any],
        force: bool = False,
    ) -> dict[str, Any]:
        """Submit enriched jobs and per-(role, source) audit logs to Worker D1."""
        if run_mode not in _VALID_RUN_MODES:
            raise ValueError(f"Invalid run_mode {run_mode!r}; expected 'cloud' or 'local_catchup'")
        payload: dict[str, Any] = {
            "run_date": run_date,
            "run_mode": run_mode,
            "jobs": [_serialize_item(item) for item in jobs],
            "source_logs": [_serialize_item(item) for item in source_logs],
        }
        if force:
            payload["force"] = True
        return self._request_json("POST", "/api/internal/ingest", json_body=payload)

    def get_pending_catchup(self, run_date: str | None = None) -> dict[str, Any]:
        """Fetch Tier 2 sources flagged needs_local_catchup=1 for run_date (YYYY-MM-DD)."""
        params = {"date": run_date} if run_date else None
        return self._request_json("GET", "/api/internal/pending-catchup", params=params)
