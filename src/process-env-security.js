// Credentials belong in the host-only environment file, never in a plugin or
// service runner's inherited environment. Match password variable names without
// knowing any deployment-specific database or organization identifier.
export function hasSensitiveProcessEnv(env, explicitKeys) {
  return explicitKeys.some(key => Object.hasOwn(env, key))
    || Object.keys(env).some(key => /_PASSWORD$/i.test(key));
}
