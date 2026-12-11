import { startOrrery } from '@mahasamuha/orrery-kit';
import { available } from './modules.js';

// startOrrery installs its own SIGTERM/SIGINT handling and logs runtime failures. A startup
// failure (config problems, Valkey unreachable) rejects here: report it and exit non-zero.
try {
  await startOrrery({ available });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
