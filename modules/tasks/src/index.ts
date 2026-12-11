export {
  VikunjaApiError,
  VikunjaClient,
  exchangeOidcCode,
  getVikunjaInfo,
} from './vikunja/client.js';
export type { VikunjaClientOptions } from './vikunja/client.js';
export type * from './vikunja/types.js';
export {
  TOKEN_PERMISSIONS,
  TOKEN_TITLE,
  VikunjaIdentityMismatchError,
  VikunjaTotpRequiredError,
  buildAuthorizeRedirect,
  completeVikunjaLink,
  mintFromSession,
} from './link.js';
export type { IdentityMismatchReason, VikunjaLinkSettings } from './link.js';
export { TasksModule } from './module.js';
export * from './tools/index.js';

import { defineModule } from '@mahasamuha/orrery-kit';
import { TasksModule } from './module.js';
import { tools } from './tools/index.js';

/** The `tasks` module manifest, for `startOrrery({ available: [tasksModule] })`. */
export const tasksModule = defineModule({ module: TasksModule, tools });
