/** Disclosure key for an org sub-group nested inside a By-host group. */
export function orgKey(host: string, org: string): string {
  return `host:${host}/org:${org.toLowerCase()}`;
}

/** Disclosure key for a scope (`org` or `org/repo`) inside a By-host group. */
export function scopeKey(host: string, scope: string): string {
  const [org = scope, repo] = scope.split("/");
  const base = orgKey(host, org);
  return repo === undefined ? base : `${base}/repo:${repo.toLowerCase()}`;
}
