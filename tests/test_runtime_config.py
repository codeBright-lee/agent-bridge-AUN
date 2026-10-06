import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "src"))

from bridge_runtime import default_qwen_workspace, find_codebuddy, python_site_candidates


def test_python_site_candidates_include_current_user_site(monkeypatch, tmp_path):
    monkeypatch.setenv("AUN_PYTHON_SITE", str(tmp_path))
    assert tmp_path in python_site_candidates()


def test_qwen_workspace_uses_environment_override(monkeypatch, tmp_path):
    monkeypatch.setenv("QWEN_WORKSPACE", str(tmp_path))
    assert default_qwen_workspace() == tmp_path


def test_codebuddy_can_be_overridden_with_package_directory(monkeypatch, tmp_path):
    package_dir = tmp_path / "codebuddy"
    executable = package_dir / "bin" / "codebuddy"
    executable.parent.mkdir(parents=True)
    executable.write_text("", encoding="utf-8")
    monkeypatch.setenv("CODEBUDDY_NPM_DIR", str(package_dir))
    assert find_codebuddy() == (package_dir, executable)
