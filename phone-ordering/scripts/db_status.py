"""Read-only: where the database stands against the models and the migrations. Prints no secrets.

    python3 scripts/db_status.py            # report only, always exits 0
Used by scripts/vercel_build.sh on preview builds, so a build log shows the state of the hosted database.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import importlib.util  # noqa: E402

from app.config import get_settings  # noqa: E402

_spec = importlib.util.spec_from_file_location("db_migrate", Path(__file__).resolve().parent / "db_migrate.py")
_db_migrate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_db_migrate)


def report() -> dict:
    return _db_migrate.status(get_settings().database_url)


if __name__ == "__main__":
    try:
        for key, value in report().items():
            print(f"DB_STATUS {key}: {value}")
    except Exception as exc:  # noqa: BLE001 - a report must never fail a build
        print(f"DB_STATUS failed: {type(exc).__name__}")
