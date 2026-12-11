"""Statistical and text models behind the intelligence API.

Everything here is deterministic and runs on CPU in milliseconds for the sizes the
control plane sends, so the service needs no GPU and no external model provider.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics.pairwise import cosine_similarity


# ---------------------------------------------------------------- duplicates (FR-PRT-03)

def _jaccard(a: set[str], b: set[str]) -> float:
    if not a and not b:
        return 0.0
    return len(a & b) / len(a | b)


def duplicate_clusters(agents: list[dict], threshold: float) -> list[dict]:
    """Group agents that do the same job.

    Similarity blends text (word and character TF-IDF over name, purpose and description)
    with the overlap of the tools each agent can call. Pairs at or above the threshold are
    linked and connected components become clusters.
    """
    n = len(agents)
    if n < 2:
        return []
    docs = [" ".join(filter(None, [a.get("name", ""), a.get("purpose", ""), a.get("description", "")])).lower() for a in agents]
    if not any(d.strip() for d in docs):
        return []
    word = TfidfVectorizer(analyzer="word", ngram_range=(1, 2), stop_words="english", sublinear_tf=True, min_df=1)
    char = TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), sublinear_tf=True, min_df=1)
    try:
        sw = cosine_similarity(word.fit_transform(docs))
    except ValueError:  # only stop words
        sw = np.zeros((n, n))
    sc = cosine_similarity(char.fit_transform(docs))
    text = 0.6 * sw + 0.4 * sc
    tools = [set(a.get("tools") or []) for a in agents]
    parent = list(range(n))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    pair_sim: dict[tuple[int, int], float] = {}
    for i in range(n):
        for j in range(i + 1, n):
            has_tools = bool(tools[i] or tools[j])
            s = 0.75 * text[i, j] + 0.25 * _jaccard(tools[i], tools[j]) if has_tools else text[i, j]
            if s >= threshold:
                pair_sim[(i, j)] = float(s)
                parent[find(i)] = find(j)
    groups: dict[int, list[int]] = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(i)
    out = []
    for members in groups.values():
        if len(members) < 2:
            continue
        sims = [v for (i, j), v in pair_sim.items() if i in members and j in members]
        out.append({"agent_ids": sorted(agents[i]["id"] for i in members), "similarity": round(float(np.mean(sims)), 4)})
    out.sort(key=lambda c: (-c["similarity"], c["agent_ids"]))
    return out


# ---------------------------------------------------------------- forecast (FR-PRT-04)

@dataclass
class Holt:
    alpha: float
    beta: float
    level: float
    trend: float
    sse: float
    resid: np.ndarray


def _holt_fit(y: np.ndarray, alpha: float, beta: float) -> Holt:
    level, trend = y[0], y[1] - y[0]
    resid = []
    sse = 0.0
    for t in range(1, len(y)):
        pred = level + trend
        err = y[t] - pred
        resid.append(err)
        sse += err * err
        new_level = alpha * y[t] + (1 - alpha) * (level + trend)
        trend = beta * (new_level - level) + (1 - beta) * trend
        level = new_level
    return Holt(alpha, beta, level, trend, sse, np.asarray(resid))


def next_periods(last: str, horizon: int) -> list[str]:
    """Continue a YYYY-MM or YYYY-MM-DD series by months or days."""
    if len(last) == 7:
        y, m = int(last[:4]), int(last[5:7])
        out = []
        for _ in range(horizon):
            m += 1
            if m > 12:
                y, m = y + 1, 1
            out.append(f"{y:04d}-{m:02d}")
        return out
    from datetime import date, timedelta
    d = date.fromisoformat(last[:10])
    return [(d + timedelta(days=i + 1)).isoformat() for i in range(horizon)]


def forecast(series: list[dict], horizon: int) -> dict:
    """Holt's linear trend with a grid-searched alpha and beta and 80 % intervals from
    one-step residuals, widened with the horizon. Short series fall back to the mean."""
    pts = sorted(series, key=lambda p: p["period"])
    y = np.asarray([float(p["value"]) for p in pts], dtype=float)
    if len(y) == 0:
        return {"points": [], "method": "none"}
    periods = next_periods(pts[-1]["period"], horizon)
    if len(y) < 4:
        mean = float(np.mean(y))
        spread = float(np.std(y)) if len(y) > 1 else abs(mean) * 0.2
        return {"points": [{"period": p, "mean": round(mean, 2), "lower": round(mean - 1.28 * spread, 2), "upper": round(mean + 1.28 * spread, 2)} for p in periods],
                "method": "mean"}
    best: Holt | None = None
    for a in np.linspace(0.1, 0.9, 9):
        for b in np.linspace(0.0, 0.5, 6):
            m = _holt_fit(y, float(a), float(b))
            if best is None or m.sse < best.sse:
                best = m
    assert best is not None
    sigma = float(np.std(best.resid, ddof=1)) if len(best.resid) > 1 else 0.0
    out = []
    for h, p in enumerate(periods, start=1):
        mean = best.level + h * best.trend
        # Variance growth for Holt's method (Hyndman & Athanasopoulos, table 7.8).
        var_mult = 1 + sum((best.alpha * (1 + j * best.beta)) ** 2 for j in range(1, h))
        width = 1.2816 * sigma * math.sqrt(var_mult)
        out.append({"period": p, "mean": round(mean, 2), "lower": round(mean - width, 2), "upper": round(mean + width, 2)})
    return {"points": out, "method": f"holt(alpha={best.alpha:.1f},beta={best.beta:.1f})"}


# ---------------------------------------------------------------- anomalies (FR-CHG-01)

def anomalies(series: list[dict], sensitivity: float) -> list[dict]:
    """Robust z-scores against a rolling median and MAD of the preceding window, so a level
    shift is flagged when it starts but does not mask later points. Points need at least
    seven earlier values."""
    pts = sorted(series, key=lambda p: p["t"])
    vals = np.asarray([float(p["value"]) for p in pts], dtype=float)
    out = []
    window = 28
    for i in range(7, len(vals)):
        hist = vals[max(0, i - window):i]
        med = float(np.median(hist))
        mad = float(np.median(np.abs(hist - med))) * 1.4826
        floor = max(abs(med) * 0.05, 1e-9)
        scale = max(mad, floor)
        score = abs(vals[i] - med) / scale
        if score >= sensitivity:
            out.append({"t": pts[i]["t"], "value": float(vals[i]), "score": round(float(score), 2), "expected": round(med, 4)})
    return out


# ---------------------------------------------------------------- KPI suggestion (FR-LED-02)

def suggest_kpis(description: str, category: str, templates: list[dict], top: int = 5) -> list[dict]:
    if not templates or not description.strip():
        return []
    texts = [t["text"].lower() for t in templates]
    vec = TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), sublinear_tf=True)
    m = vec.fit_transform(texts + [f"{category} {description}".lower()])
    sims = cosine_similarity(m[-1], m[:-1]).ravel()
    ranked = sorted(zip(templates, sims), key=lambda x: -x[1])[:top]
    return [{"id": t["id"], "score": round(float(s), 4)} for t, s in ranked if s > 0]
