from fastapi.testclient import TestClient

from server import app


def test_agent_analysis_requires_configured_shared_secret(monkeypatch):
    client = TestClient(app)
    monkeypatch.delenv("AGENT_INTERNAL_KEY", raising=False)
    response = client.post("/analyze", json={"symbol": "NVDA"})
    assert response.status_code == 503

    monkeypatch.setenv("AGENT_INTERNAL_KEY", "test-agent-secret")
    assert client.post("/analyze", json={"symbol": "NVDA"}).status_code == 401
    assert client.post("/analyze/compare", json={"analysis": {"symbol": "NVDA"}}).status_code == 401
    assert client.get("/models").status_code == 401


def test_authorized_agent_request_reaches_analysis(monkeypatch):
    client = TestClient(app)
    monkeypatch.setenv("AGENT_INTERNAL_KEY", "test-agent-secret")
    response = client.post(
        "/analyze",
        headers={"x-agent-key": "test-agent-secret"},
        json={},
    )
    # The request passes authentication and then fails normal input validation.
    assert response.status_code == 422
