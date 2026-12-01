"""Catalog fixture for Gateway tests that run before frontend packaging."""
import json
from pathlib import Path
from shutil import copyfile

import pytest

from gateway.extensions.superagent import workbench


@pytest.fixture
def workbench_catalog_assets(tmp_path, monkeypatch):
    vendor = Path(__file__).resolve().parents[1] / "frontend" / "vendor" / "workbench"
    for name in ("business-catalog.json", "experts.json"):
        copyfile(vendor / name, tmp_path / name)
    sample = {"asset": {"title": "Fixture", "revisionId": "1", "sectionId": "section", "body": "Fixture rule"},
              "useCase": {"id": "fixture-case"}}
    (tmp_path / "workbench-fixtures.json").write_text(json.dumps(sample))
    monkeypatch.setattr(workbench, "ASSETS", tmp_path)
