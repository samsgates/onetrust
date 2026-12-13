"""Statistical and text models behind the intelligence API.

Everything here is deterministic and runs on CPU in milliseconds for the sizes the
control plane sends, so the service needs no GPU and no external model provider.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
import math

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
        sc = cosine_similarity(char.fit_transform(docs))
    except ValueError:
        return []
    try:
        sw = cosine_similarity(word.fit_transform(docs))
        text = 0.6 * sw + 0.4 * sc
    except ValueError:
        # Only stop words, CJK, or single-char tokens: rely on character n-grams at full weight.
        text = sc
    tools = [set(a.get("tools") or []) for a in agents]
    parent = list(range(n))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    # Pre-filter candidate pairs via NumPy: even with Jaccard = 1.0, a pair can only reach
    # threshold if 0.75 * text + 0.25 >= threshold => text >= (threshold - 0.25) / 0.75.
    min_text_with_tools = max(0.0, (threshold - 0.25) / 0.75 - 1e-12)
    edges: list[tuple[int, int, float]] = []
    for i in range(n - 1):
        row = text[i, i + 1:]
        cand_offsets = np.flatnonzero(row >= min_text_with_tools)
        ti = tools[i]
        for off in cand_offsets:
            j = i + 1 + int(off)
            tj = tools[j]
            t_sim = float(row[off])
            if ti or tj:
                s = 0.75 * t_sim + 0.25 * _jaccard(ti, tj)
            else:
                s = t_sim
            if s >= threshold:
                edges.append((i, j, float(s)))
                ri, rj = find(i), find(j)
                if ri != rj:
                    parent[ri] = rj

    groups: dict[int, list[int]] = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(i)

    # Aggregate cluster edge similarities in O(E) instead of scanning member lists.
    cluster_sum: dict[int, float] = {}
    cluster_cnt: dict[int, int] = {}
    for i, _j, sim in edges:
        root = find(i)
        cluster_sum[root] = cluster_sum.get(root, 0.0) + sim
        cluster_cnt[root] = cluster_cnt.get(root, 0) + 1

    out = []
    for root, members in groups.items():
        if len(members) < 2:
            continue
        cnt = cluster_cnt.get(root, 0)
        mean_sim = cluster_sum.get(root, 0.0) / cnt if cnt > 0 else 0.0
        out.append({"agent_ids": sorted(agents[i]["id"] for i in members), "similarity": round(mean_sim, 4)})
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
    level, trend = float(y[0]), float(y[1] - y[0])
    resid = []
    sse = 0.0
    for t in range(1, len(y)):
        pred = level + trend
        err = float(y[t]) - pred
        resid.append(err)
        sse += err * err
        new_level = alpha * float(y[t]) + (1.0 - alpha) * (level + trend)
        trend = beta * (new_level - level) + (1.0 - beta) * trend
        level = new_level
    return Holt(alpha, beta, level, trend, sse, np.asarray(resid, dtype=float))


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
    d = date.fromisoformat(last[:10])
    return [(d + timedelta(days=i + 1)).isoformat() for i in range(horizon)]


def forecast(series: list[dict], horizon: int) -> dict:
    """Holt's linear trend with a grid-searched alpha and beta and 80 % intervals from
    one-step residuals, widened with the horizon. Short series fall back to the mean."""
    if not series:
        return {"points": [], "method": "none"}
    # Deduplicate identical periods (keep latest entry per period) and sort chronologically.
    dedup: dict[str, float] = {}
    for p in series:
        val = float(p["value"])
        if math.isfinite(val):
            dedup[p["period"]] = val
    if not dedup:
        return {"points": [], "method": "none"}
    ordered_periods = sorted(dedup.keys())
    y = np.asarray([dedup[k] for k in ordered_periods], dtype=float)
    periods = next_periods(ordered_periods[-1], horizon)
    if len(y) < 4:
        mean = float(np.mean(y))
        spread = float(np.std(y)) if len(y) > 1 else abs(mean) * 0.2
        if not math.isfinite(spread):
            spread = 0.0
        return {"points": [{"period": p, "mean": round(mean, 2), "lower": round(mean - 1.28 * spread, 2), "upper": round(mean + 1.28 * spread, 2)} for p in periods],
                "method": "mean"}
    best: Holt | None = None
    for a in np.linspace(0.1, 0.9, 9):
        for b in np.linspace(0.0, 0.5, 6):
            m = _holt_fit(y, float(a), float(b))
            if not math.isfinite(m.sse):
                continue
            if best is None or m.sse < best.sse:
                best = m
    if best is None:
        mean = float(np.mean(y))
        return {"points": [{"period": p, "mean": round(mean, 2), "lower": round(mean, 2), "upper": round(mean, 2)} for p in periods], "method": "mean"}
    # Skip the forced-zero t=1 initialization residual when enough residuals remain.
    res = best.resid[1:] if len(best.resid) > 2 else best.resid
    sigma = float(np.std(res, ddof=1)) if len(res) > 1 else 0.0
    if not math.isfinite(sigma):
        sigma = 0.0
    out = []
    for h, p in enumerate(periods, start=1):
        mean = best.level + h * best.trend
        # Variance growth for Holt's method (Hyndman & Athanasopoulos, table 7.8).
        var_mult = 1.0 + sum((best.alpha * (1.0 + j * best.beta)) ** 2 for j in range(1, h))
        width = 1.2816 * sigma * math.sqrt(var_mult)
        if not (math.isfinite(mean) and math.isfinite(width)):
            mean, width = 0.0, 0.0
        out.append({"period": p, "mean": round(mean, 2), "lower": round(mean - width, 2), "upper": round(mean + width, 2)})
    return {"points": out, "method": f"holt(alpha={best.alpha:.1f},beta={best.beta:.1f})"}


# ---------------------------------------------------------------- anomalies (FR-CHG-01)

def _parse_ts_key(raw: str) -> tuple[int, float, str]:
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return (0, dt.timestamp(), raw)
    except ValueError:
        return (1, 0.0, raw)


def anomalies(series: list[dict], sensitivity: float) -> list[dict]:
    """Robust z-scores against a rolling median and MAD of the preceding window, so a level
    shift is flagged when it starts but does not mask later points. Points need at least
    seven earlier values."""
    pts = sorted(series, key=lambda p: _parse_ts_key(p["t"]))
    vals = np.asarray([float(p["value"]) for p in pts], dtype=float)
    n = len(vals)
    if n <= 7:
        return []
    out = []
    window = 28
    # Initial ramp-up (7..min(window, n)-1) has growing window lengths.
    ramp_end = min(window, n)
    for i in range(7, ramp_end):
        hist = vals[:i]
        med = float(np.median(hist))
        mad = float(np.median(np.abs(hist - med))) * 1.4826
        scale = max(mad, max(abs(med) * 0.05, 1e-9))
        score = abs(vals[i] - med) / scale
        if math.isfinite(score) and score >= sensitivity:
            out.append({"t": pts[i]["t"], "value": float(vals[i]), "score": round(float(score), 2), "expected": round(med, 4)})
    # Vectorized rolling window for i >= window.
    if n > window:
        windows = np.lib.stride_tricks.sliding_window_view(vals[:-1], window)
        meds = np.median(windows, axis=1)
        mads = np.median(np.abs(windows - meds[:, None]), axis=1) * 1.4826
        floors = np.maximum(np.abs(meds) * 0.05, 1e-9)
        scales = np.maximum(mads, floors)
        scores = np.abs(vals[window:] - meds) / scales
        hits = np.flatnonzero(np.isfinite(scores) & (scores >= sensitivity))
        for idx in hits:
            i = window + int(idx)
            out.append({
                "t": pts[i]["t"],
                "value": float(vals[i]),
                "score": round(float(scores[idx]), 2),
                "expected": round(float(meds[idx]), 4),
            })
    return out


# ---------------------------------------------------------------- KPI suggestion (FR-LED-02)

def suggest_kpis(description: str, category: str, templates: list[dict], top: int = 5) -> list[dict]:
    if not templates or not description.strip():
        return []
    texts = [t["text"].lower() for t in templates]
    vec = TfidfVectorizer(analyzer="char_wb", ngram_range=(3, 5), sublinear_tf=True)
    try:
        m = vec.fit_transform(texts + [f"{category} {description}".lower()])
    except ValueError:
        return []
    sims = cosine_similarity(m[-1], m[:-1]).ravel()
    ranked = sorted(zip(templates, sims), key=lambda x: -x[1])[:top]
    return [{"id": t["id"], "score": round(float(s), 4)} for t, s in ranked if s > 0]
