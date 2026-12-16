"""Request an owner-verified operation. The printed marker is not acceptance."""
import http.client
import json
import os
from pathlib import Path
import re
import sys


def rejected(response, token):
    # Never echo a traceback, request, response headers, or non-JSON body.
    detail = "no error description"
    try:
        error = json.loads(response.read(2048))["error"]
        if isinstance(error, str) and error.strip():
            detail = " ".join(error.replace(token, "[redacted]").split())
            detail = "".join(c for c in detail if c.isprintable()).replace(token, "[redacted]")[:300]
    except (ValueError, TypeError, KeyError, OSError, http.client.HTTPException):
        pass
    sys.exit(f"Server rejected the request (HTTP {response.status}). {detail}")


def main():
    try:
        claude = sys.argv[1:2] == ["--claude"]
        agy = sys.argv[1:2] == ["--agy"]
        raw, = sys.argv[3:] if agy else sys.argv[2:] if claude else sys.argv[1:]
        if agy:
            if not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", sys.argv[2]):
                raise ValueError()
            thread = "agy:" + sys.argv[2]
        else:
            thread = os.environ["CLAUDE_CODE_HOST_SESSION_ID" if claude else "CODEX_THREAD_ID"].strip()
        if claude and not thread.startswith("local_"):
            raise ValueError()
        token = (Path.home() / ".config/agent-manager/token").read_text().strip()
        port = int(os.environ.get("AM_PORT") or 7777)
        if not thread or not token or not 1 <= port <= 65535:
            raise ValueError()
    except (KeyError, OSError, ValueError, RuntimeError):
        name = "AGY conversation ID" if agy else "CLAUDE_CODE_HOST_SESSION_ID" if claude else "CODEX_THREAD_ID"
        sys.exit(f"Request not sent. Check the request, {name}, AM_PORT and local token file before retrying.")

    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        # Only the explicit connection attempt is known to precede every write.
        try:
            conn.connect()
        except PermissionError:
            sys.exit("Request not sent. Loopback permission denied. Follow SKILL.md section 1 for approval of this exact command.")
        except ConnectionRefusedError:
            sys.exit("Request not sent. Local connection refused. Check the server and port before retrying.")
        except OSError:
            sys.exit("Request not sent. Could not connect to the local server. Check connectivity before retrying.")

        conn.request("POST", "/api/act/idea-worker", json.dumps({"thread": thread, "raw": raw}),
                     {"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 202:
            rejected(response, token)
        marker = json.loads(response.read(512))["marker"]
        if not re.fullmatch(r"AM-IDEA-PROOF [0-9a-f]{32} [0-9a-f]{64}", marker):
            raise ValueError()
        print(marker, end="" if agy else "\n")
    finally:
        conn.close()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Request unconfirmed. Check the original key before retrying.")
