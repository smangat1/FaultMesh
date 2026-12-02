const fs = require('node:fs');
const path = require('node:path');

function resolveBackend({
  root = path.join(__dirname, '../..'),
  env = process.env,
  platform = process.platform,
} = {}) {
  function isExecutable(file) {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  }

  const override = env.FAULTMESH_EXECUTABLE;
  if (override) {
    if (!path.isAbsolute(override) || !isExecutable(override)) {
      throw new Error('FAULTMESH_EXECUTABLE must be an absolute path to an executable FaultMesh CLI.');
    }
    return override;
  }

  const entryPoint = platform === 'win32' ? ['Scripts', 'faultmesh.exe'] : ['bin', 'faultmesh'];
  const environments = [path.join(root, '.venv'), env.VIRTUAL_ENV];
  for (const location of environments) {
    if (!location || !path.isAbsolute(location)) continue;
    const candidate = path.join(location, ...entryPoint);
    if (isExecutable(candidate)) return candidate;
  }

  throw new Error(
    'FaultMesh backend is missing. Install it into .venv at the repository root, '
    + 'or set FAULTMESH_EXECUTABLE to the absolute path of the installed CLI. See ui/README.md.',
  );
}

module.exports = { resolveBackend };
