"""Knowledge_Base: store resolved/escalated incidents and find similar ones.

Similarity score (pure function ``similarity``), range 0..1::

    score = 0.4 * same_service + 0.4 * jaccard(signature_a, signature_b) + 0.2 * same_category

* ``same_service``: 1.0 when both services are set and equal, else 0.0.
* ``jaccard``: |A & B| / |A | B| over alert-signature tokens (e.g. "orders-api:cpu_percent");
  0.0 when both are empty.
* ``same_category``: 1.0 when both root-cause categories are set and equal, else 0.0.

Ranking is by non-increasing score; ties are broken by recency (higher id first).
"""
from __future__ import annotations

import json
from typing import Any, Iterable, Mapping, Optional

from .db import Database

W_SERVICE = 0.4
W_SIGNATURE = 0.4
W_CATEGORY = 0.2

OUTCOME_RESOLVED = "resolved"
OUTCOME_UNRESOLVED = "unresolved"
_OUTCOME_ALIASES = {"resolved": OUTCOME_RESOLVED, "unresolved": OUTCOME_UNRESOLVED,
                    "escalated": OUTCOME_UNRESOLVED}


def normalize_signature(sig: Any) -> frozenset[str]:
    """Turn a signature (JSON text, comma text, or iterable of tokens) into a token set."""
    if sig is None:
        return frozenset()
    if isinstance(sig, str):
        text = sig.strip()
        if not text:
            return frozenset()
        if text.startswith("["):
            try:
                return frozenset(str(t) for t in json.loads(text))
            except ValueError:
                pass
        return frozenset(t.strip() for t in text.split(",") if t.strip())
    return frozenset(str(t) for t in sig)


def jaccard(a: Iterable[str], b: Iterable[str]) -> float:
    sa, sb = frozenset(a), frozenset(b)
    union = sa | sb
    if not union:
        return 0.0
    return len(sa & sb) / len(union)


def similarity(query: Mapping[str, Any], entry: Mapping[str, Any]) -> float:
    """Pure similarity between a query and a stored entry (both mappings)."""
    qs, es = query.get("service"), entry.get("service")
    qc, ec = query.get("category"), entry.get("category")
    same_service = 1.0 if qs and es and qs == es else 0.0
    same_category = 1.0 if qc and ec and qc == ec else 0.0
    sig = jaccard(normalize_signature(query.get("signature")),
                  normalize_signature(entry.get("signature")))
    return W_SERVICE * same_service + W_SIGNATURE * sig + W_CATEGORY * same_category


def rank_similar(query: Mapping[str, Any], entries: Iterable[Mapping[str, Any]],
                 limit: int = 3) -> list[dict[str, Any]]:
    """Pure ranking: top ``limit`` entries by score desc, then recency (id desc)."""
    scored = [(similarity(query, e), e.get("id") or 0, e) for e in entries]
    scored.sort(key=lambda t: (-t[0], -t[1]))
    return [{**dict(e), "similarity": s} for s, _, e in scored[:max(0, limit)]]


class KnowledgeBase:
    def __init__(self, db: Database) -> None:
        self.db = db

    def store(self, incident: Mapping[str, Any]) -> int:
        """Store a resolved or escalated incident; returns the knowledge id.

        ``incident`` keys: incident_id, service, category, signature (iterable of tokens
        or string), root_cause, action, outcome ('resolved' or 'unresolved'/'escalated'),
        ttr_seconds.
        """
        outcome = _OUTCOME_ALIASES.get(str(incident.get("outcome", "")).lower())
        if outcome is None:
            raise ValueError("outcome must be 'resolved' or 'unresolved'")
        sig = sorted(normalize_signature(incident.get("signature")))
        return self.db.insert("knowledge", {
            "incident_id": incident.get("incident_id"),
            "service": incident.get("service"),
            "category": incident.get("category"),
            "signature": json.dumps(sig),
            "root_cause": incident.get("root_cause"),
            "action": incident.get("action"),
            "outcome": outcome,
            "ttr_seconds": incident.get("ttr_seconds"),
        })

    @staticmethod
    def _decode(row: dict[str, Any]) -> dict[str, Any]:
        row["signature"] = sorted(normalize_signature(row.get("signature")))
        return row

    def find_similar(self, query: Mapping[str, Any], limit: int = 3) -> list[dict[str, Any]]:
        limit = min(limit, 3)
        exclude = query.get("incident_id")
        rows = self.db.query("SELECT * FROM knowledge")
        if exclude is not None:
            rows = [r for r in rows if r["incident_id"] != exclude]
        return [self._decode(r) for r in rank_similar(query, rows, limit)]

    def success_for(self, query: Mapping[str, Any]) -> Optional[dict[str, Any]]:
        """Most similar past incident with outcome 'resolved' (None if none)."""
        rows = self.db.query("SELECT * FROM knowledge WHERE outcome=?", (OUTCOME_RESOLVED,))
        exclude = query.get("incident_id")
        if exclude is not None:
            rows = [r for r in rows if r["incident_id"] != exclude]
        ranked = rank_similar(query, rows, 1)
        return self._decode(ranked[0]) if ranked else None

    def list(self, service: Optional[str] = None,
             category: Optional[str] = None) -> list[dict[str, Any]]:
        where, params = [], []
        for col, val in (("service", service), ("category", category)):
            if val is not None:
                where.append(f"{col}=?")
                params.append(val)
        sql = "SELECT * FROM knowledge"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY id DESC"
        return [self._decode(r) for r in self.db.query(sql, params)]
