"""Local demo: API + dashboard on a throwaway DB, seeded with synthetic calls.

    HUB_BASE_URL=http://localhost:4000 HUB_API_KEY=cpk_... .venv/bin/python scripts/demo_server.py
    (then open http://127.0.0.1:8000)
The hub must be a DEVELOPMENT Cassidy's POS hub: it is the menu and every price. Without HUB_BASE_URL and
HUB_API_KEY the dashboard still opens, but calls are refused and nothing is seeded.
Login tokens: demo-admin-token-0000000 (owner, admin), demo-manager-token-000000 (manager, admin), demo-staff-token-0000000 (staff).
"""
import os
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
os.chdir(ROOT)
sys.path.insert(0, str(ROOT))
PORT = int(os.environ.get("PORT", "8000"))
tmp = tempfile.mkdtemp(prefix="cassidys-demo-")
os.environ.update(ENVIRONMENT="development", DATABASE_URL=f"sqlite:///{tmp}/demo.db",
                  HUB_BASE_URL=os.environ.get("HUB_BASE_URL", ""), HUB_API_KEY=os.environ.get("HUB_API_KEY", ""),
                  AGENT_API_TOKENS="voice:demo-agent-token-0000000",
                  STAFF_API_TOKENS="frontcounter:demo-staff-token-0000000",
                  ADMIN_API_TOKENS="owner:demo-admin-token-0000000,manager:demo-manager-token-000000")


def seed():
    import httpx
    for _ in range(100):
        try:
            httpx.get(f"http://127.0.0.1:{PORT}/api/health")
            break
        except httpx.HTTPError:
            time.sleep(0.1)
    os.environ["BASE_URL"] = f"http://127.0.0.1:{PORT}"
    import runpy
    runpy.run_path(str(ROOT / "scripts" / "seed_demo.py"))


if __name__ == "__main__":
    import uvicorn
    if os.environ["HUB_BASE_URL"] and os.environ["HUB_API_KEY"]:
        threading.Thread(target=seed, daemon=True).start()
    else:
        print("HUB_BASE_URL and HUB_API_KEY are not set: calls will be refused and no demo calls are seeded.")
    uvicorn.run("app.api.main:app_factory", factory=True, port=PORT)
