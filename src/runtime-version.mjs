import { installedVersion } from './update-center.mjs';

// The bundled MCP can run without package.json. Capture the Hub's version at
// import time too, so replacing the package on disk doesn't change its identity.
export const MCP_VERSION = typeof __DSH_BUILD_VERSION__ === 'string'
  ? __DSH_BUILD_VERSION__ : installedVersion();
