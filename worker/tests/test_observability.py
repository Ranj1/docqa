"""Request IDs in jobs, and the /metrics endpoint."""

import json
import logging
import socket
import urllib.request

from docqa_worker.metrics import start_metrics_server
from docqa_worker.pipeline import parse_job

DOC = "6f1c2b9e-8d7a-4b5c-9d3e-2f1a0b9c8d7e"
WS = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"


def body(**extra) -> bytes:
    return json.dumps({"version": 1, "documentId": DOC, "workspaceId": WS, "storageKey": "k/1"} | extra).encode()


def test_a_job_keeps_its_request_id_and_drops_one_that_could_fake_a_log_line():
    assert parse_job(body(requestId="f3a9c1d2e4b5a697")).request_id == "f3a9c1d2e4b5a697"
    assert parse_job(body(requestId="abc\nERROR fake line")).request_id is None
    assert parse_job(body(requestId=42)).request_id is None
    # Jobs queued before request IDs existed still work.
    assert parse_job(body()).request_id is None


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_metrics_are_served_in_the_prometheus_text_format():
    port = free_port()
    start_metrics_server(port)

    with urllib.request.urlopen(f"http://127.0.0.1:{port}/metrics", timeout=5) as res:
        text = res.read().decode()
        assert res.headers["Content-Type"].startswith("text/plain")

    assert "# TYPE docqa_worker_jobs_total counter" in text
    assert "# TYPE docqa_worker_stage_duration_seconds histogram" in text
    assert "process_resident_memory_bytes" in text
    assert "_created" not in text  # turned off: series we don't use


def test_a_busy_metrics_port_does_not_stop_the_worker(caplog):
    with socket.socket() as taken:
        taken.bind(("0.0.0.0", 0))
        taken.listen()
        port = taken.getsockname()[1]
        with caplog.at_level(logging.ERROR, logger="docqa_worker.metrics"):
            start_metrics_server(port)  # must not raise
    assert f"Metrics are off: could not use port {port}" in caplog.text


def test_port_zero_turns_metrics_off():
    start_metrics_server(0)  # nothing to check except that it returns quietly
