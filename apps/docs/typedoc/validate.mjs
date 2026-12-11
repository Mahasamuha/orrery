// @ts-check
import { Converter } from 'typedoc';

/**
 * TypeDoc plugin: runs TypeDoc's validation (notDocumented, notExported, invalidLink, per the
 * `validation` option) once conversion finishes, and fails the build on any warning or error.
 * starlight-typedoc converts and renders but never calls `app.validate()`, and nothing else turns
 * `treatWarningsAsErrors` into a failure, so without this both settings are silently ignored.
 *
 * @param {import('typedoc').Application} app
 */
export function load(app) {
  app.converter.on(Converter.EVENT_END, (context) => {
    app.validate(context.project);
    if (app.logger.hasErrors() || app.logger.hasWarnings()) {
      throw new Error(
        'TypeDoc reported problems in the kit API docs (see the warnings above); fix the doc comments',
      );
    }
  });
}
