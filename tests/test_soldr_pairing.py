import hashlib
import re
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from forge_dash.app import create_app
from forge_dash.config import Settings
from forge_dash.soldr_github import GitHubIdentity, GitHubPairing
from forge_dash.viewer import SESSION_COOKIE, Viewer


class Credential(BaseModel):
    token: str


class WorkerGrant(BaseModel):
    origin: str
    token: str


class Pairing(BaseModel):
    device_code: str
    user_code: str
    verification_uri: str
    expires_in: int
    interval: int


def test_pairing_start_returns_distinct_public_and_private_codes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    config = GitHubPairing("id", "secret", 6856673, b"test-key" * 4)
    monkeypatch.setattr(GitHubPairing, "from_env", lambda: config)
    app, _ = create_app(Settings())
    with TestClient(app) as client:
        response = client.post("/api/v1/soldr/pairings")
        assert response.status_code == 201
        assert response.headers["cache-control"] == "no-store"
        pairing = Pairing.model_validate_json(response.content)
        assert pairing.expires_in == 1800
        assert pairing.verification_uri == "https://forge-ci.com/soldr/pair"
        assert len(pairing.device_code) >= 43
        assert pairing.user_code not in pairing.device_code
        headers = {"Authorization": f"Bearer {pairing.device_code}"}
        assert client.post("/api/v1/soldr/pairings/poll", headers=headers).status_code == 202
        headers = {"Authorization": f"Bearer {pairing.user_code}"}
        assert client.post("/api/v1/soldr/pairings/poll", headers=headers).status_code == 404


def test_browser_has_a_pairing_code_form() -> None:
    app, _ = create_app(Settings())
    with TestClient(app) as client:
        response = client.get("/soldr/pair")
        assert response.status_code == 200
        assert 'name="user_code"' in response.text
        assert "soldr pair" in response.text
        assert response.headers["cache-control"] == "no-store"
        pairing_policy = response.headers["content-security-policy"]
        assert "form-action 'self' https://github.com" in pairing_policy
        dashboard = client.get("/dashboard")
        assert "form-action 'self'" in dashboard.headers["content-security-policy"]
        assert "github.com" not in dashboard.headers["content-security-policy"]


@pytest.mark.parametrize(("account_id", "expected"), [(6856673, 200), (42, 403)])
def test_github_approval_issues_one_device_credential(
    monkeypatch: pytest.MonkeyPatch, account_id: int, expected: int
) -> None:
    config = GitHubPairing("id", "secret", 6856673, b"test-key" * 4)

    def identity(_config: GitHubPairing, code: str, verifier: str) -> GitHubIdentity:
        assert code == "github-code"
        assert len(verifier) >= 43
        return GitHubIdentity(id=account_id, login="customer")

    monkeypatch.setattr(GitHubPairing, "from_env", lambda: config)
    monkeypatch.setattr(GitHubPairing, "identity", identity)
    monkeypatch.setenv("FORGE_SOLDR_WORKER_ORIGIN", "https://build.forge-ci.com")
    monkeypatch.setenv("FORGE_SOLDR_WORKER_KEY", "worker-key" * 4)
    app, _ = create_app(Settings())
    with TestClient(app, base_url="https://forge-ci.com") as client:
        response = client.post("/api/v1/soldr/pairings")
        pairing = Pairing.model_validate_json(response.content)
        response = client.post(
            "/soldr/pair", data={"user_code": pairing.user_code}, follow_redirects=False
        )
        assert response.status_code == 303
        location = urlparse(response.headers["location"])
        assert location.netloc == "github.com"
        query = parse_qs(location.query)
        assert query["code_challenge_method"] == ["S256"]
        callback = "/soldr/pair/github"
        params = {"state": query["state"][0], "code": "github-code"}
        with TestClient(app, base_url="https://forge-ci.com") as other_browser:
            assert other_browser.get(callback, params=params).status_code == 400
        assert client.get(callback, params=params).status_code == expected
        assert client.get(callback, params=params).status_code == 400
        headers = {"Authorization": f"Bearer {pairing.device_code}"}
        response = client.post("/api/v1/soldr/pairings/poll", headers=headers)
        if expected == 200:
            assert response.status_code == 200
            assert b'"github_login":"customer"' in response.content
            assert b'"token":"v1.6856673.' in response.content
            credential = Credential.model_validate_json(response.content)
            session = "/api/v1/soldr/session"
            bearer = {"Authorization": f"Bearer {credential.token}"}
            replacement_app, _ = create_app(Settings())
            with TestClient(replacement_app) as replacement:
                assert replacement.get(session, headers=bearer).status_code == 204
                forged = {"Authorization": f"Bearer {credential.token}0"}
                assert replacement.get(session, headers=forged).status_code == 401
                discovery = "/api/v1/soldr/worker"
                assert replacement.post(discovery, headers=forged).status_code == 401
                response = replacement.post(discovery, headers=bearer)
                assert response.status_code == 200
                assert response.headers["cache-control"] == "no-store"
                worker = WorkerGrant.model_validate_json(response.content)
                assert worker.origin == "https://build.forge-ci.com"
                assert worker.token.startswith("w1.6856673.")
                assert (
                    replacement.get(
                        session, headers={"Authorization": f"Bearer {worker.token}"}
                    ).status_code
                    == 401
                )
            assert client.post("/api/v1/soldr/pairings/poll", headers=headers).status_code == 404
        else:
            assert response.status_code == 202


def test_pairing_is_disabled_without_github_configuration(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(GitHubPairing, "from_env", lambda: None)
    app, _ = create_app(Settings())
    with TestClient(app) as client:
        assert client.post("/api/v1/soldr/pairings").status_code == 503


def test_splash_and_dashboard_require_browser_login(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    config = GitHubPairing("id", "secret", 6856673, b"test-key" * 4)
    monkeypatch.setattr(GitHubPairing, "from_env", lambda: config)

    def identity(_config: GitHubPairing, _code: str, _verifier: str) -> GitHubIdentity:
        return GitHubIdentity(id=6856673, login="customer")

    monkeypatch.setattr(GitHubPairing, "identity", identity)
    (tmp_path / "dashboard-splash.html").write_text("Sign in with GitHub")
    (tmp_path / "index.html").write_text("Fleet utilization")
    (tmp_path / "assets").mkdir()
    issued_at = 1_800_000_000
    now = issued_at
    week = 7 * 24 * 60 * 60
    tokens = {
        "admin-droplet": hashlib.sha256(b"droplet-fixture").hexdigest(),
        "dell-jw22zc3": hashlib.sha256(b"runner-fixture").hexdigest(),
    }
    app, _ = create_app(
        Settings(static_dir=tmp_path, legacy_ingest=True, token_hashes=tokens), clock=lambda: now
    )
    with TestClient(app, base_url="https://forge-ci.com", follow_redirects=False) as client:
        assert client.get("/").text == "Sign in with GitHub"
        assert client.get("/dashboard").headers["location"] == "/"
        assert client.get("/index.html").status_code == 404
        assert client.get("/api/git-ops").status_code == 401
        snapshot: dict[str, object] = {"observed_at": now, "repositories": []}
        runner_headers = {"Authorization": "Bearer runner-fixture"}
        droplet_headers = {"Authorization": "Bearer droplet-fixture"}
        assert (
            client.post("/api/git-ops/ingest", json=snapshot, headers=runner_headers).status_code
            == 403
        )
        assert (
            client.post("/api/git-ops/ingest", json=snapshot, headers=droplet_headers).status_code
            == 204
        )
        event = {
            "id": "one",
            "runner": "dyn-forge-ci-1",
            "job": "Build",
            "phase": "started",
            "observed_at": now,
        }
        assert (
            client.post(
                "/api/git-ops/runner-event", json=event, headers=droplet_headers
            ).status_code
            == 403
        )
        for _ in range(2):
            assert (
                client.post(
                    "/api/git-ops/runner-event", json=event, headers=runner_headers
                ).status_code
                == 204
            )
        login = client.get("/login")
        assert login.status_code == 303
        query = parse_qs(urlparse(login.headers["location"]).query)
        assert query["code_challenge_method"] == ["S256"]
        params = {"state": query["state"][0], "code": "github-code"}
        with TestClient(app, base_url="https://forge-ci.com") as other_browser:
            assert other_browser.get("/soldr/pair/github", params=params).status_code == 400
        callback = client.get("/soldr/pair/github", params=params)
        assert callback.headers["location"] == "/dashboard"
        session_cookie = next(
            cookie
            for cookie in callback.headers.get_list("set-cookie")
            if cookie.startswith("__Host-forge-session=")
        )
        assert "HttpOnly" in session_cookie
        assert f"Max-Age={week}" in session_cookie
        assert client.get("/dashboard").text == "Fleet utilization"
        assert client.get("/api/hosts").status_code == 200
        feed = client.get("/api/git-ops")
        assert feed.headers["cache-control"] == "private, no-store"
        assert feed.json() == {
            "now": now,
            "actions": snapshot,
            "runner_events": [
                {**event, "result": None, "host": "dell-jw22zc3", "repo": None},
            ],
        }
        assert client.get("/soldr/pair/github", params=params).status_code == 400
        assert client.post("/logout").headers["location"] == "/"
        assert client.get("/dashboard").headers["location"] == "/"

        headers = {"Cookie": session_cookie.split(";", 1)[0]}
        now = issued_at + week - 1
        assert client.get("/dashboard", headers=headers).text == "Fleet utilization"
        now += 1
        assert client.get("/dashboard", headers=headers).headers["location"] == "/"


def test_dashboard_is_home_even_with_a_viewer_session(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    root = Path(__file__).resolve().parents[1]
    blueprint = (root / "render.yaml").read_text(encoding="utf-8")
    dashboard_default = re.search(
        r'^ +\- key: FORGE_ENABLE_LEGACY_INGEST\n +value: "([01])"$', blueprint, re.MULTILINE
    )
    assert dashboard_default is not None, "Render must declare the dashboard default"
    monkeypatch.setenv("FORGE_ENABLE_LEGACY_INGEST", dashboard_default.group(1))
    monkeypatch.setenv("FORGE_STATIC_DIR", str(tmp_path))
    monkeypatch.setenv("FORGE_VIEWER_SESSION_KEY", "x" * 32)
    monkeypatch.setenv("FORGE_SIGNAL_READER_TOKENS", '{"forge-ci":"reader-fixture"}')
    monkeypatch.setattr(
        GitHubPairing, "from_env", lambda: GitHubPairing("id", "secret", 42, b"x" * 32)
    )

    def identity(_config: GitHubPairing, _code: str, _verifier: str) -> GitHubIdentity:
        return GitHubIdentity(id=42, login="admin")

    monkeypatch.setattr(GitHubPairing, "identity", identity)
    splash = (root / "frontend/dashboard-splash.html").read_text(encoding="utf-8")
    (tmp_path / "dashboard-splash.html").write_text(splash, encoding="utf-8")
    (tmp_path / "splash.html").write_text("Viewer sign-in", encoding="utf-8")
    (tmp_path / "index.html").write_text("Fleet utilization", encoding="utf-8")
    (tmp_path / "v2.html").write_text("Run viewer")
    (tmp_path / "assets").mkdir()

    def clock() -> float:
        return 1_800_000_000

    app, _ = create_app(clock=clock)
    viewer = Viewer.from_env(clock)
    with TestClient(app, base_url="https://forge-ci.com", follow_redirects=False) as client:
        client.cookies.set(SESSION_COOKIE, viewer.seal("viewer", "forge-ci", 3600))
        home = client.get("/")
        assert home.status_code == 200
        assert '<a class="sign-in" href="/login">Sign in with GitHub' in home.text
        sign_in = client.get("/login")
        assert sign_in.status_code == 303
        state = parse_qs(urlparse(sign_in.headers["location"]).query)["state"][0]
        callback = client.get("/soldr/pair/github", params={"state": state, "code": "fixture"})
        assert callback.headers["location"] == "/dashboard"
        assert client.get("/").headers["location"] == "/dashboard"
        assert client.get("/dashboard").text == "Fleet utilization"
        assert client.get("/v2").text == "Run viewer"
