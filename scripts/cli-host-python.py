#!/usr/bin/env python3
"""Minimal JSONL host example; this is a protocol client, not an Agent."""
import argparse
import json
import subprocess
import sys
import uuid


def main():
    # Console streams can use a legacy code page on Windows. The CLI protocol
    # returns UTF-8 JSON, so keep the host's final JSON line UTF-8 as well.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("cli_path")
    parser.add_argument("workspace")
    parser.add_argument("project")
    parser.add_argument("task")
    parser.add_argument("--cancel", action="store_true")
    parser.add_argument("--timeout-seconds", type=int)
    args = parser.parse_args()
    request_id = str(uuid.uuid4())
    command = [args.cli_path, "exec", "--workspace", args.workspace, "--jsonl"]
    if args.timeout_seconds is not None:
        command += ["--timeout-seconds", str(args.timeout_seconds)]
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, text=True, encoding="utf-8", bufsize=1)
    try:
        request = {"protocolVersion": 1, "requestId": request_id, "project": args.project, "task": args.task}
        process.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
        process.stdin.flush()
        start = json.loads(process.stdout.readline())
        run_id = start.get("runId")
        if (start.get("type") != "start" or start.get("protocolVersion") != 1
                or start.get("requestId") != request_id or not run_id):
            raise RuntimeError("invalid CLI start event")
        if args.cancel:
            process.stdin.write(json.dumps({"type": "cancel", "requestId": request_id, "runId": run_id}) + "\n")
            process.stdin.flush()
        else:
            process.stdin.close()  # EOF ends this one-shot client's control channel.
        result = None
        for line in process.stdout:
            event = json.loads(line)
            if (event.get("protocolVersion") != 1 or event.get("requestId") != request_id
                    or event.get("runId") != run_id):
                raise RuntimeError("CLI event identity mismatch")
            if event.get("type") == "result":
                if result is not None:
                    raise RuntimeError("duplicate CLI result")
                result = event
        code = process.wait(timeout=(args.timeout_seconds or 30) + 10)
        expected = {0: "succeeded", 2: "failed", 3: "failed", 4: "denied",
                    5: "failed", 6: "timed_out", 7: "cancelled"}.get(code)
        if result is None or result.get("status") != expected:
            raise RuntimeError("missing terminal result or exit/status mismatch")
        print(json.dumps(result, ensure_ascii=False))
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        if process.stdin and not process.stdin.closed:
            process.stdin.close()


if __name__ == "__main__":
    main()
