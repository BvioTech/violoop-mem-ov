# Engine tests

Run `npm run test:engine` from the repository root after `npm run setup`.
The runner discovers the full engine suite, checks that every `test_*.py`
file contributes a passing case, and runs the migration timing and repository
guards.

To run one engine test during development, use the repository environment from
the engine directory, for example:

```sh
cd engine
../.venv/bin/python -m pytest tests/session/test_graph_completion.py
```
