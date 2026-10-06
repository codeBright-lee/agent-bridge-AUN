"""Runtime path discovery shared by the bridge entry points."""

from __future__ import annotations

import os
import sys
from pathlib import Path


def python_site_candidates() -> list[Path]:
    """Return likely user-site locations, including an explicit override."""
    candidates: list[Path] = []
    override = os.environ.get("AUN_PYTHON_SITE")
    if override:
        candidates.append(Path(override).expanduser())

    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        packages = Path(local_app_data) / "Packages"
        candidates.extend(sorted(packages.glob("PythonSoftwareFoundation.Python.3.*_qbz5n2kfra8p0/LocalCache/local-packages/Python*/site-packages")))

    candidates.append(Path(sys.prefix) / "Lib" / "site-packages")
    candidates.append(Path.home() / ".local" / "lib" / f"python{sys.version_info.major}.{sys.version_info.minor}" / "site-packages")

    result: list[Path] = []
    for candidate in candidates:
        candidate = candidate.resolve()
        if candidate not in result:
            result.append(candidate)
    return result


def default_qwen_workspace() -> Path:
    override = os.environ.get("QWEN_WORKSPACE")
    if override:
        return Path(override).expanduser()
    app_data = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    return app_data / "QwenWorkCN" / "workspace"


def find_codebuddy() -> tuple[Path, Path] | None:
    """Find the npm package directory and its launcher script."""
    candidates: list[Path] = []
    override = os.environ.get("CODEBUDDY_NPM_DIR")
    if override:
        candidates.append(Path(override).expanduser())
    app_data = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    candidates.append(app_data / "npm" / "node_modules" / "@tencent-ai" / "codebuddy-code")
    candidates.append(Path.home() / ".npm" / "node_modules" / "@tencent-ai" / "codebuddy-code")

    for package_dir in candidates:
        package_dir = package_dir.resolve()
        launcher = package_dir / "bin" / "codebuddy"
        if launcher.is_file():
            return package_dir, launcher
    return None
