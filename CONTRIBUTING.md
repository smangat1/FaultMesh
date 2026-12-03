# Contributing

Use Python 3.11 or newer, create a virtual environment, and install `.[dev]`. For the desktop UI,
use Node.js 22.12+ and run `npm ci` inside `ui/`.

Run `pytest -m 'not container'`, `ruff check .`, and `mypy` for Python changes, and `npm test` and
`npm run build` inside `ui/` for frontend or Electron changes before opening a pull request. The
complete local workflow, including optional real-model and Docker isolation checks, is in
[docs/testing.md](docs/testing.md).

Security-sensitive changes to sandboxing or Electron IPC require tests and explicit documentation of
the trust boundary. Do not include model weights, proprietary benchmark data, secrets, or reports
from third-party repositories without permission.

