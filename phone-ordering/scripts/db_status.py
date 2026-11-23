"""Read-only: where the database stands against the models and the migrations. Prints no secrets.

    python3 scripts/db_status.py            # report only, always exits 0
Used by scripts/vercel_build.sh on preview builds, so a build log shows the state of the hosted database.
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from sqlalchemy import create_engine, inspect, text  # noqa: E402

from app.config import get_settings  # noqa: E402
from app.db.models import Base  # noqa: E402


def report() -> dict:
    engine = create_engine(get_settings().database_url)
    insp = inspect(engine)
    tables = set(insp.get_table_names())
    version = None
    if "alembic_version" in tables:
        with engine.connect() as c:
            version = c.execute(text("select version_num from alembic_version")).scalar()
    missing_tables, missing_columns = [], {}
    for table in Base.metadata.sorted_tables:
        if table.name not in tables:
            missing_tables.append(table.name)
            continue
        have = {c["name"] for c in insp.get_columns(table.name)}
        lacking = sorted(c.name for c in table.columns if c.name not in have)
        if lacking:
            missing_columns[table.name] = lacking
    return {"dialect": engine.dialect.name, "alembic_version": version, "tables": sorted(tables),
            "missing_tables": missing_tables, "missing_columns": missing_columns}


if __name__ == "__main__":
    try:
        for key, value in report().items():
            print(f"DB_STATUS {key}: {value}")
    except Exception as exc:  # noqa: BLE001 - a report must never fail a build
        print(f"DB_STATUS failed: {type(exc).__name__}")
