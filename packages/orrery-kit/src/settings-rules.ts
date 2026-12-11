import type { StandardSchemaV1 } from '@standard-schema/spec';
import type { SettingsSpec, SettingsValues } from './types.js';

/** One problem reported by a {@link SettingsRule}. */
export interface SettingsRuleProblem {
  /**
   * The setting key (without the `ORRERY_<NAME>__` prefix) the problem is about. The kit
   * reports it as `ORRERY_<NAME>__<key>: <message>`. Without a key it is reported as
   * `module <name> settings: <message>`.
   */
  readonly key?: string;
  /** What is wrong. Must not include any setting value: it ends up in startup logs. */
  readonly message: string;
}

/**
 * A cross-key check on a module's settings, declared in `OrreryModule.settingsRules` as an
 * instance. The kit runs it at startup after every key has been validated by its own schema and
 * before `configure`. It runs only when every key in {@link SettingsRule.keys} is declared in
 * the module's `settings` spec and passed its own validation (an unset optional key counts as
 * passed, so its value is `undefined`); a rule never sees an invalid value, and one failing key
 * does not stop other rules from running. A rule that throws is reported as a config problem,
 * with the thrown error kept as the cause. Rules are not asynchronous.
 *
 * Write a custom rule by extending this class; a rule that only names keys (like
 * {@link RequiredTogether}) is generic over them and works on any module.
 *
 * @typeParam S - The settings spec of the module the rule is for.
 * @typeParam K - The keys of `S` the rule reads.
 */
export abstract class SettingsRule<S extends SettingsSpec, K extends keyof S & string> {
  /** The setting keys this rule reads and is passed. */
  abstract readonly keys: readonly K[];

  /**
   * Checks the parsed values of {@link SettingsRule.keys}. Return a problem, several, or
   * nothing when the values are fine. Problem messages must not include values.
   */
  abstract check(
    values: Pick<SettingsValues<S>, K>,
  ): SettingsRuleProblem | readonly SettingsRuleProblem[] | undefined;
}

/**
 * Shared rule: the given settings must all be set or all be unset. Reports one problem when
 * some but not all are set (not `undefined` after validation), for example a credential pair.
 * The message lists the bare keys (`IDENTITY_CLAIM and IDENTITY_LINK_KEY must be set together`)
 * and the kit adds the `module <name> settings:` prefix.
 *
 * ```ts
 * readonly settingsRules = [new RequiredTogether('IDENTITY_CLAIM', 'IDENTITY_LINK_KEY')];
 * ```
 *
 * The keys must be declared in the module's `settings` spec, normally as optional schemas.
 */
export class RequiredTogether<K extends string> extends SettingsRule<
  Readonly<Record<K, StandardSchemaV1>>,
  K
> {
  readonly keys: readonly K[];

  /**
   * Requires that the given settings are either all set or all unset.
   *
   * @param first - First setting key.
   * @param second - Second setting key.
   * @param rest - Any further setting keys.
   */
  constructor(first: K, second: K, ...rest: readonly K[]) {
    super();
    this.keys = [first, second, ...rest];
  }

  check(values: Readonly<Record<K, unknown>>): SettingsRuleProblem | undefined {
    const set = this.keys.filter((key) => values[key] !== undefined);
    if (set.length === 0 || set.length === this.keys.length) return undefined;
    return { message: `${this.keys.join(' and ')} must be set together` };
  }
}
