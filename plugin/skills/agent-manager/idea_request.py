"""Request an owner-verified operation. The printed marker is not acceptance."""
import http.client
import json
import os
from pathlib import Path
import re
import sys


def main():
    raw, = sys.argv[1:]
    thread = os.environ["CODEX_THREAD_ID"]
    token = (Path.home() / ".config/agent-manager/token").read_text().strip()
    port = int(os.environ.get("AM_PORT") or 7777)
    if not thread or not token or not 1 <= port <= 65535:
        raise ValueError()
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=8)
    try:
        conn.request("POST", "/api/act/idea-worker", json.dumps({"thread": thread, "raw": raw}),
                     {"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 202:
            raise ValueError()
        marker = json.loads(response.read(512))["marker"]
        if not re.fullmatch(r"AM-IDEA-PROOF [0-9a-f]{32} [0-9a-f]{64}", marker):
            raise ValueError()
        print(marker)
    finally:
        conn.close()


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit("Request unconfirmed. Check the original key before retrying.")
