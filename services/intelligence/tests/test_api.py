import os

from fastapi.testclient import TestClient

from app.main import app
from app import models

H = {"authorization": "Bearer " + os.environ["INTERNAL_SERVICE_TOKEN"]}
client = TestClient(app)


def test_auth_required():
    assert client.post("/v1/forecast", json={"series": [], "horizon": 1}).status_code == 401
    assert client.get("/healthz").status_code == 200


def test_duplicates_groups_same_job():
    agents = [
        {"id": "a", "name": "Password reset bot", "purpose": "Resets user passwords in Entra after identity checks", "tools": ["entra.user.reset_password"]},
        {"id": "b", "name": "Password reset assistant", "purpose": "Resets user passwords in Entra after identity verification", "tools": ["entra.user.reset_password"]},
        {"id": "c", "name": "Invoice matcher", "purpose": "Matches supplier invoices to purchase orders in SAP", "tools": ["sap.invoice.read"]},
    ]
    r = client.post("/v1/duplicates", json={"agents": agents, "threshold": 0.6}, headers=H)
    assert r.status_code == 200
    clusters = r.json()["clusters"]
    assert len(clusters) == 1 and clusters[0]["agent_ids"] == ["a", "b"]
    assert 0.6 <= clusters[0]["similarity"] <= 1


def test_forecast_follows_trend_with_intervals():
    series = [{"period": f"2026-{m:02d}", "value": 1000 + 100 * m} for m in range(1, 11)]
    r = client.post("/v1/forecast", json={"series": series, "horizon": 3}, headers=H).json()
    assert [p["period"] for p in r["points"]] == ["2026-11", "2026-12", "2027-01"]
    assert abs(r["points"][0]["mean"] - 2100) < 5
    assert all(p["lower"] <= p["mean"] <= p["upper"] for p in r["points"])
    assert r["method"].startswith("holt")


def test_forecast_short_series_uses_mean():
    r = models.forecast([{"period": "2026-01", "value": 10}, {"period": "2026-02", "value": 20}], 2)
    assert r["method"] == "mean" and r["points"][0]["mean"] == 15


def test_anomalies_flags_spike_not_noise():
    series = [{"t": f"2026-01-{d:02d}", "value": 100 + (d % 3)} for d in range(1, 29)]
    series[20]["value"] = 400
    found = client.post("/v1/anomalies", json={"series": series}, headers=H).json()["anomalies"]
    assert [a["t"] for a in found] == ["2026-01-21"]
    assert found[0]["score"] > 3.5


def test_kpi_suggestions_rank_relevant_template_first():
    templates = [
        {"id": "itsm.l1_resolved_without_reassignment", "text": "L1 tickets resolved by the agent without reassignment to a human"},
        {"id": "finance.invoice_auto_matched", "text": "Supplier invoices matched to purchase orders automatically"},
    ]
    r = client.post("/v1/kpi-suggest", json={"description": "Agent resolves L1 service desk tickets", "category": "TASK", "templates": templates}, headers=H).json()
    assert r["suggestions"][0]["id"] == "itsm.l1_resolved_without_reassignment"


def test_validation_rejects_bad_period():
    r = client.post("/v1/forecast", json={"series": [{"period": "Jan", "value": 1}], "horizon": 1}, headers=H)
    assert r.status_code == 422
