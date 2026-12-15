/** How this CLI was started, so every command it prints can be pasted as is: `pnpm omb` in a
 * checkout, the Docker image's `docker compose exec omb deepseek-bot` (OMB_CLI_PREFIX), or plain `deepseek-bot`. */
export function cliPrefix(env: NodeJS.ProcessEnv = process.env, _script = process.argv[1] ?? ""): string {
  const fixed = env.OMB_CLI_PREFIX?.trim();
  if (fixed) return fixed;
  if (env.npm_lifecycle_event === "omb") return "pnpm omb";
  // Release archives are installed from GitHub. Never suggest fetching a namesake package from npm.
  return "deepseek-bot";
}

/** `deepseek-bot <rest>` the way this CLI was started. */
export function cliCommand(rest: string, env?: NodeJS.ProcessEnv, script?: string): string {
  return `${cliPrefix(env, script)} ${rest}`;
}
