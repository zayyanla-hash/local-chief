#!/usr/bin/env python3
"""Lightweight pure-Python TF-IDF style retriever (zero external vector DBs)."""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any

TOKEN_RE = re.compile(r"[a-z0-9']+")


def tokenize(text: str) -> list[str]:
    return TOKEN_RE.findall(text.lower())


def _tfidf_vector(tokens: list[str], idf: dict[str, float]) -> dict[str, float]:
    if not tokens:
        return {}
    counts = Counter(tokens)
    total = len(tokens)
    vec = {tok: (cnt / total) * idf.get(tok, 1.0) for tok, cnt in counts.items()}
    norm = math.sqrt(sum(v * v for v in vec.values()))
    if norm == 0.0:
        return {}
    return {k: v / norm for k, v in vec.items()}


def _cosine_sim(a: dict[str, float], b: dict[str, float]) -> float:
    if not a or not b:
        return 0.0
    if len(a) > len(b):
        a, b = b, a
    return sum(val * b.get(key, 0.0) for key, val in a.items())


def retrieve_top_k(examples_path: Path, query: str, top_k: int = 5) -> list[dict[str, Any]]:
    """Retrieve the top-k (them -> me) style pairs closest to `query` via TF-IDF."""
    if not examples_path.exists():
        return []

    raw = json.loads(examples_path.read_text(encoding="utf-8"))
    pairs: list[dict[str, Any]] = raw.get("pairs", [])
    if not pairs or top_k <= 0:
        return []

    docs_tokens = [tokenize(p.get("them", "")) for p in pairs]
    n_docs = len(docs_tokens)
    df: Counter[str] = Counter()
    for toks in docs_tokens:
        df.update(set(toks))

    idf = {tok: math.log((1.0 + n_docs) / (1.0 + freq)) + 1.0 for tok, freq in df.items()}
    query_tokens = tokenize(query)
    for tok in query_tokens:
        if tok not in idf:
            idf[tok] = math.log((1.0 + n_docs) / 1.0) + 1.0

    q_vec = _tfidf_vector(query_tokens, idf)

    scored: list[tuple[float, int, dict[str, Any]]] = []
    for idx, (pair, toks) in enumerate(zip(pairs, docs_tokens)):
        d_vec = _tfidf_vector(toks, idf)
        score = _cosine_sim(q_vec, d_vec)
        # Keep recency as deterministic tie-breaker (higher idx = newer pair)
        scored.append((score, idx, pair))

    scored.sort(key=lambda item: (round(item[0], 6), item[1]), reverse=True)
    return [
        {
            "them": pair["them"],
            "me": pair["me"],
            "timestamp": pair.get("timestamp", ""),
            "score": round(score, 4),
        }
        for score, _idx, pair in scored[:top_k]
    ]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Retrieve top-k style examples using TF-IDF.")
    parser.add_argument("--file", type=Path, required=True, help="Path to <slug>.json style examples")
    parser.add_argument("--query", required=True, help="Incoming message text")
    parser.add_argument("--top-k", type=int, default=5, help="Number of pairs to return")
    args = parser.parse_args(argv)

    results = retrieve_top_k(args.file, args.query, args.top_k)
    print(json.dumps(results, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
