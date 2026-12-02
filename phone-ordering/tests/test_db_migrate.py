"""The hosted build's migration step (scripts/db_migrate.py), on throwaway SQLite databases."""

import importlib.util
from pathlib import Path

import pytest
from sqlalchemy import create_engine, inspect, text

from app.db.models import Base

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("db_migrate", ROOT / "scripts" / "db_migrate.py")
db_migrate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(db_migrate)


def _url(tmp_path) -> str:
    return f"sqlite:///{tmp_path / 'm.db'}"


def _state(url):
    engine = create_engine(url)
    insp = inspect(engine)
    with engine.connect() as c:
        version = c.execute(text("select version_num from alembic_version")).scalar()
    return set(insp.get_table_names()), version


def test_an_empty_database_gets_the_whole_schema(tmp_path):
    url = _url(tmp_path)
    db_migrate.migrate(url)
    tables, version = _state(url)
    assert {t.name for t in Base.metadata.sorted_tables} <= tables and version == db_migrate.HEAD


def test_the_hosted_database_as_found_is_stamped_then_given_the_missing_table(tmp_path):
    """Production on 2026-11-23: every table but playbook_versions, and no alembic stamp at all."""
    url = _url(tmp_path)
    engine = create_engine(url)
    Base.metadata.create_all(engine, tables=[t for t in Base.metadata.sorted_tables if t.name != "playbook_versions"])
    from sqlalchemy.orm import Session

    from app.db import models as m
    with Session(engine) as s:
        s.add(m.Setting(key="ai_mode", value="test_only", updated_by="test"))
        s.commit()
    db_migrate.migrate(url)
    tables, version = _state(url)
    assert "playbook_versions" in tables and version == db_migrate.HEAD
    with engine.connect() as c:  # nothing that was there is touched
        assert c.execute(text("select value from settings where key='ai_mode'")).scalar() == "test_only"
    db_migrate.migrate(url)  # running it again changes nothing
    assert _state(url) == (tables, version)


def test_an_unstamped_database_that_differs_from_the_first_schema_is_refused(tmp_path):
    url = _url(tmp_path)
    engine = create_engine(url)
    with engine.begin() as c:
        c.execute(text("create table orders (id varchar primary key)"))  # an orders table missing columns
    with pytest.raises(SystemExit) as stop:
        db_migrate.migrate(url)
    assert "by hand" in str(stop.value)
    assert "alembic_version" not in set(inspect(engine).get_table_names())


def test_head_is_the_newest_migration_file():
    from alembic.config import Config
    from alembic.script import ScriptDirectory
    assert ScriptDirectory.from_config(Config(str(ROOT / "alembic.ini"))).get_current_head() == db_migrate.HEAD
