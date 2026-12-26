"""Behavioral boundaries for the device-oriented memory service."""

import pytest

from openviking_cli.utils.config.embedding_config import EmbeddingConfig, EmbeddingModelConfig
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig
from openviking.models.vlm.base import VLMFactory
from openviking_cli.utils.config.vlm_config import VLMConfig


@pytest.mark.parametrize("provider", ["gemini", "ollama", "litellm", "volcengine", "local"])
def test_removed_embedding_providers_are_rejected(provider):
    model = dict(provider=provider, model="test", dimension=1024, api_key="test")
    with pytest.raises(ValueError, match="not supported"):
        EmbeddingModelConfig(**model)
    with pytest.raises(ValueError, match="not supported"):
        EmbeddingConfig(dense=model)


@pytest.mark.parametrize("backend", ["cuvs", "volcengine", "http", "opengauss", "vikingdb"])
def test_removed_vector_backends_are_rejected(backend):
    with pytest.raises(ValueError, match="Invalid VectorDB backend"):
        VectorDBBackendConfig(backend=backend)


@pytest.mark.parametrize("provider", ["ollama", "litellm", "volcengine", "openai-codex"])
def test_removed_vlm_providers_are_rejected(provider):
    config = dict(provider=provider, model="test", api_key="test")
    with pytest.raises(ValueError, match="not supported"):
        VLMConfig(**config)
    with pytest.raises(ValueError, match="not supported"):
        VLMFactory.create(config)


def test_memory_training_and_link_utilities_remain_importable():
    from openviking.session.memory.utils.memory_file_utils import MemoryFileUtils
    from openviking.session.memory.utils.link_renderer import LinkRenderer
    from openviking.session.train.components.snapshotter import ContentHashPolicySnapshotter
    from openviking.eval.recorder import IORecord

    assert all((MemoryFileUtils, LinkRenderer, ContentHashPolicySnapshotter, IORecord))
