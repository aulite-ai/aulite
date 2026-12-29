/**
 * Arguments of the `aulite` subcommands. Every flag takes a value:
 * `--key ./file`, never a bare `--force`.
 */

/** The value given for `--name`, or undefined. */
export function flagValue(args: readonly string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  const value = i !== -1 ? args[i + 1] : undefined;
  return value !== undefined && !value.startsWith("--") ? value : undefined;
}

/** The first argument that is neither a flag nor the value of one. */
export function positional(args: readonly string[]): string | undefined {
  return args.find((arg, i) => !arg.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
}
