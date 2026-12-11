import { startOrrery } from '@mahasamuha/orrery-kit';
import { available } from './modules.js';

// startOrrery installs its own SIGTERM/SIGINT handling and logs runtime failures. A startup
// failure (config problems, Valkey unreachable) rejects here: report it and exit non-zero.
try {
  await startOrrery({ available });
} catch (err) {
  // The whole error, cause chain included (ConfigError carries the original configure throw).
  console.error(err);
  process.exitCode = 1;
}
