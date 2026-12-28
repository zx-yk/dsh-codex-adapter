import { installedVersion } from './update-center.mjs';

// The bundled MCP can run without package.json. The Hub tracks its own load time.
export const MCP_VERSION = typeof __DSH_BUILD_VERSION__ === 'string'
  ? __DSH_BUILD_VERSION__ : installedVersion();
