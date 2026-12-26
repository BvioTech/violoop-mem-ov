"""Unit tests for GitConfig pydantic model."""
import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from openviking_cli.utils.config import (
    GitConfig,
    GitLocalConfig,
    OpenVikingConfig,
)
from openviking.utils.agfs_utils import _build_git_config_dict


class TestGitConfigDefaults:
    def test_enabled_by_default(self):
        cfg = GitConfig()
        assert cfg.enabled is True
        assert cfg.backend == "local"
        assert cfg.default_branch == "main"
        assert cfg.author_name == "viking-bot"
        assert cfg.author_email == "bot@viking.local"

    def test_local_subconfig_defaults(self):
        cfg = GitConfig()
        assert isinstance(cfg.local, GitLocalConfig)
        assert cfg.local.base_dir == ""


class TestGitConfigValidation:
    def test_invalid_backend_rejected(self):
        with pytest.raises(ValidationError):
            GitConfig(backend="ftp")

    def test_unknown_field_rejected(self):
        with pytest.raises(ValidationError):
            GitConfig(unknown_thing=True)

    def test_enabled_with_local_backend_ok(self):
        cfg = GitConfig(enabled=True, backend="local", local=GitLocalConfig(base_dir="/tmp/git"))
        assert cfg.enabled is True
        assert cfg.local.base_dir == "/tmp/git"


class TestGitConfigOnOpenVikingConfig:
    def test_open_viking_config_has_git_field_with_default(self):
        cfg = OpenVikingConfig(storage={"workspace": "/tmp/x"})
        assert isinstance(cfg.git, GitConfig)
        assert cfg.git.enabled is True
        assert cfg.git.backend == "local"
        assert isinstance(cfg.git.local, GitLocalConfig)

    def test_open_viking_config_accepts_git_section(self):
        cfg = OpenVikingConfig(
            storage={"workspace": "/tmp/x"},
            git={
                "enabled": True,
                "backend": "local",
                "local": {"base_dir": "/tmp/g"},
            },
        )
        assert cfg.git.enabled is True
        assert cfg.git.local.base_dir == "/tmp/g"

    def test_git_config_round_trip_via_config_file(self, tmp_path):
        """Round-trip the new `git` section through the runtime JSON file loader."""
        from openviking_cli.utils.config.open_viking_config import (
            OpenVikingConfigSingleton,
        )

        cfg_dict = {
            "storage": {"workspace": str(tmp_path / "data")},
            "git": {
                "enabled": True,
                "backend": "local",
                "default_branch": "main",
                "author_name": "viking-bot",
                "author_email": "bot@viking.local",
                "local": {"base_dir": str(tmp_path / "git")},
            },
        }
        cfg_path = tmp_path / "ov.conf"
        cfg_path.write_text(json.dumps(cfg_dict))

        cfg = OpenVikingConfigSingleton._load_from_file(str(cfg_path))

        assert cfg.git.enabled is True
        assert cfg.git.local.base_dir == str(tmp_path / "git")


class TestGitInheritsFromAgfs:
    """git section inherits unset defaults from storage.agfs."""

    def test_no_git_section_local_agfs(self):
        cfg = OpenVikingConfig(storage={"workspace": "/tmp/x"})
        assert cfg.git.enabled is True
        assert cfg.git.backend == "local"
        assert cfg.git.s3 is None

    def test_memory_agfs_maps_to_local(self):
        cfg = OpenVikingConfig(
            storage={"workspace": "/tmp/x", "agfs": {"backend": "memory"}}
        )
        assert cfg.git.backend == "local"

class TestBuildGitConfigDictLocal:
    """A5.3 — regression: local backend still builds only a 'local' section."""

    def test_local_builds_local_section_only(self):
        cfg = GitConfig(enabled=True, backend="local", local=GitLocalConfig(base_dir="/tmp/g"))
        out = _build_git_config_dict(cfg, Path("/tmp/storage"))
        assert out["backend"] == "local"
        assert "local" in out
        assert "s3" not in out
        assert out["local"]["base_dir"] == "/tmp/g"

    def test_local_base_dir_defaults_to_storage_git(self):
        cfg = GitConfig(enabled=True, backend="local")
        out = _build_git_config_dict(cfg, Path("/tmp/storage"))
        assert out["local"]["base_dir"] == str(Path("/tmp/storage") / ".ovgit")
