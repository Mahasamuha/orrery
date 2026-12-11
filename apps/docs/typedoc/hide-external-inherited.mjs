// @ts-check
import { Converter } from 'typedoc';

/**
 * TypeDoc plugin: drops members a class inherits from outside the documented packages
 * (JS `Error`'s `stack`, `cause`, `captureStackTrace`, ... on every error class). Members
 * inherited from another kit class stay: their `inheritedFrom` reference resolves to a
 * documented reflection, while an external one does not.
 *
 * @param {import('typedoc').Application} app
 */
export function load(app) {
  app.converter.on(Converter.EVENT_RESOLVE_END, (context) => {
    const { project } = context;
    for (const reflection of Object.values(project.reflections)) {
      if (!('inheritedFrom' in reflection)) continue;
      const from = /** @type {import('typedoc').ReferenceType | undefined} */ (
        reflection.inheritedFrom
      );
      if (from !== undefined && from.reflection === undefined) {
        project.removeReflection(reflection);
      }
    }
  });
}
