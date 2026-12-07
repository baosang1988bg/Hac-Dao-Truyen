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
