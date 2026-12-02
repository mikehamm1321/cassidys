"""Bring the database to the current schema. Run by scripts/vercel_build.sh on production builds.

    python3 scripts/db_migrate.py

- An empty database gets every migration.
- A database with the tables of the first schema but no alembic stamp (the hosted database was first
  created without one) is stamped at that first schema, provided no column of it is missing, and then
  given the later migrations. If columns are missing it is refused: that needs a person.
- Afterwards the result is checked against the models; anything still missing is an error.
Only ever adds; prints no secrets. Exits non-zero on any problem, which fails the build, so production
stays on the previous deployment.
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from alembic import command  # noqa: E402
from alembic.config import Config  # noqa: E402
from sqlalchemy import create_engine, inspect, text  # noqa: E402

from app.db.models import Base  # noqa: E402

FIRST = "f4dbdaef704d"   # the initial schema
HEAD = "a1c3e5b7d9f0"    # keep equal to the newest file in migrations/versions (tests/test_db_migrate.py)
LATER_TABLES = {"playbook_versions"}  # tables that migrations after FIRST create


def status(url: str) -> dict:
    engine = create_engine(url)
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
    engine.dispose()
    return {"dialect": engine.dialect.name, "alembic_version": version, "tables": sorted(tables),
            "missing_tables": missing_tables, "missing_columns": missing_columns}


def _config(url: str) -> Config:
    cfg = Config()  # no ini file: alembic must not reconfigure the process's logging
    cfg.set_main_option("script_location", str(ROOT / "migrations"))
    cfg.attributes["database_url"] = url  # migrations/env.py uses this when present
    return cfg


def migrate(url: str) -> None:
    before = status(url)
    print(f"DB_MIGRATE before: version={before['alembic_version']} missing_tables={before['missing_tables']} "
          f"missing_columns={before['missing_columns']}")
    ours = {t.name for t in Base.metadata.sorted_tables}
    present = ours & set(before["tables"])
    if before["alembic_version"] is None and present:
        first_missing = [t for t in before["missing_tables"] if t not in LATER_TABLES]
        if before["missing_columns"] or first_missing:
            raise SystemExit("DB_MIGRATE refused: the database has no migration stamp and differs from the first "
                             f"schema (tables {first_missing}, columns {before['missing_columns']}); migrate it by hand")
        command.stamp(_config(url), FIRST)
        print(f"DB_MIGRATE stamped {FIRST}")
    command.upgrade(_config(url), "head")
    after = status(url)
    print(f"DB_MIGRATE after: version={after['alembic_version']} missing_tables={after['missing_tables']} "
          f"missing_columns={after['missing_columns']}")
    if after["missing_tables"] or after["missing_columns"]:
        raise SystemExit("DB_MIGRATE failed: the schema is still incomplete after migrating")


if __name__ == "__main__":
    from app.config import get_settings
    migrate(get_settings().database_url)
