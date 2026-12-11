import type { ModuleManifest } from '@mahasamuha/orrery-kit';
import { tasksModule } from '@mahasamuha/orrery-module-tasks';

/** Every module this image can run; ORRERY_MODULES selects which start. */
export const available: readonly ModuleManifest[] = [tasksModule];
