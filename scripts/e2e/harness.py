"""Shared helpers for the end-to-end checks: HTTP calls against the running stack, SQL through
`docker compose exec`, and a PASS/FAIL report. Python standard library only."""
import json
import os
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE = os.environ.get("E2E_BASE_URL", "http://localhost:3000")
KEY = "dev-secret-key"
PROJECT = str(Path(__file__).resolve().parents[2])  # repository root (holds docker-compose.yml)

# Pin the settings the checks depend on, whatever the local .env says: docker compose reads .env for
# variable substitution, and LLM_PROVIDER=anthropic there would make these checks call (and pay for)
# the real model and change their outcomes.
ENV = dict(
    os.environ,
    LLM_PROVIDER="fake",
    EMBEDDINGS_PROVIDER="fake",
    FAKE_MODE="none",
    API_KEY=KEY,
)

results = []


def req(method, path, body=None, headers=None, raw=None, key=False):
    """Returns (status, lower-cased headers, parsed JSON or text)."""
    h = dict(headers or {})
    if key:
        h["X-API-Key"] = KEY
    data = None
    if raw is not None:
        data = raw if isinstance(raw, bytes) else raw.encode()
    elif body is not None:
        data = json.dumps(body).encode()
        h.setdefault("Content-Type", "application/json")
    r = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            status, hdrs, text = resp.status, dict(resp.headers), resp.read().decode()
    except urllib.error.HTTPError as e:
        status, hdrs, text = e.code, dict(e.headers), e.read().decode()
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = text
    return status, {k.lower(): v for k, v in hdrs.items()}, parsed


def compose(*args, env=None, check=True):
    return subprocess.run(["docker", "compose", *args], cwd=PROJECT, env=env or ENV,
                          capture_output=True, text=True, check=check)


def sql(query):
    out = compose("exec", "-T", "db", "psql", "-U", "triage", "-d", "triage", "-tAc", query, check=False)
    return out.stdout.strip()


def reset():
    sql("truncate ticket_events, llm_calls, triage_results, triage_cache, tickets cascade")


def stack(**overrides):
    """(Re)starts api and workers with these settings on top of the pinned defaults."""
    env = dict(ENV, **{k: str(v) for k, v in overrides.items()})
    compose("up", "-d", "--wait", "api", "worker", env=env)


def check(name, ok, detail=""):
    results.append((name, bool(ok), detail))
    mark = "PASS" if ok else "FAIL"
    print(f"  [{mark}] {name}" + (f"  -- {detail}" if detail and not ok else ""))


def section(title):
    print(f"\n== {title}")


def submit(subject="Help", body="Something is wrong", email="edge@example.com", headers=None):
    return req("POST", "/v1/tickets", {"subject": subject, "body": body, "customerEmail": email}, headers=headers)


def ticket(tid):
    return req("GET", f"/v1/tickets/{tid}", key=True)[2]


def wait_for(fn, timeout=30, every=0.5):
    end = time.time() + timeout
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(every)
    return None


def summary():
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} checks passed")
    for name, _, detail in failed:
        print(f"  FAILED: {name}  -- {detail}")
    return not failed
