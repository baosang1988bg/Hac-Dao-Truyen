"""Kiểm tra vệ sinh các file GitHub Actions workflow (.github/workflows/*.yml):
- Không còn dùng bản Action cũ chạy Node 20 đã bị GitHub deprecate.
- deploy_prod.yml có trigger tự động sau CI trên nhánh prod.
- cloud_sync.yml không còn hardcode HACDAO_ALLOW_CLOUD_WRITES='false' cố định làm
  mọi lượt chạy tay thất bại.
"""
from pathlib import Path
import re

WORKFLOWS_DIR = Path(__file__).resolve().parents[1] / ".github" / "workflows"

DEPRECATED_NODE20_ACTIONS = (
    "actions/checkout@v4",
    "actions/setup-node@v4",
    "actions/setup-python@v5",
    "actions/upload-artifact@v4",
)


def test_no_deprecated_node20_github_actions():
    workflows = sorted(WORKFLOWS_DIR.glob("*.yml"))
    assert workflows, "Không tìm thấy workflow nào trong .github/workflows/"
    offenders = []
    for wf in workflows:
        text = wf.read_text(encoding="utf-8")
        for action in DEPRECATED_NODE20_ACTIONS:
            if action in text:
                offenders.append(f"{wf.name}: {action}")
    assert not offenders, f"Còn Action Node 20 đã deprecate: {offenders}"


def test_workflows_valid_yaml_if_pyyaml_available():
    try:
        import yaml
    except ImportError:
        return
    for wf in sorted(WORKFLOWS_DIR.glob("*.yml")):
        data = yaml.safe_load(wf.read_text(encoding="utf-8"))
        assert isinstance(data, dict), f"{wf.name} không parse được thành YAML mapping"
        assert "jobs" in data, f"{wf.name} thiếu mục jobs"


def test_deploy_prod_triggers_automatically_after_ci():
    text = (WORKFLOWS_DIR / "deploy_prod.yml").read_text(encoding="utf-8")
    assert "workflow_run:" in text
    assert re.search(r"workflows:\s*\['CI'\]", text)
    assert "check_deploy_needed.mjs" in text
    assert "APP_COMMIT_SHA" in text


def test_cloud_sync_allows_confirmed_manual_writes():
    text = (WORKFLOWS_DIR / "cloud_sync.yml").read_text(encoding="utf-8")
    assert "confirm_cloud_writes:" in text
    assert "HACDAO_ALLOW_CLOUD_WRITES: 'false'" not in text


def test_ci_has_concurrency_paths_ignore_and_preflight():
    text = (WORKFLOWS_DIR / "ci.yml").read_text(encoding="utf-8")
    assert "concurrency:" in text
    assert "cancel-in-progress: true" in text
    assert "paths-ignore:" in text
    assert "preflight:" in text
    assert "needs: preflight" in text


def test_cloudflare_scheduled_workflows_guard_missing_secrets():
    for name in ("schema_drift_check.yml", "build_catalog.yml", "deploy_prod.yml"):
        text = (WORKFLOWS_DIR / name).read_text(encoding="utf-8")
        assert "steps.secrets.outputs.ready == 'true'" in text, f"{name} thiếu pre-check secret Cloudflare"


def test_preflight_classify_changed_files():
    from tools.preflight_check import classify_changed_files

    assert classify_changed_files(["plans/demo.md", "docs/x.md"]) == {
        "backend": False, "worker": False, "frontend": False
    }
    assert classify_changed_files(["frontend/src/pages/HomePage.jsx"]) == {
        "backend": False, "worker": False, "frontend": True
    }
    assert classify_changed_files(["crawlers/fetcher.py"]) == {
        "backend": True, "worker": False, "frontend": False
    }
    assert classify_changed_files(["src/index.js"]) == {
        "backend": False, "worker": True, "frontend": False
    }
    assert classify_changed_files([".github/workflows/ci.yml"]) == {
        "backend": True, "worker": True, "frontend": True
    }
