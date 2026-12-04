/** Disclosure key for an org sub-group nested inside a By-host group. */
export function orgKey(host: string, org: string): string {
  return `host:${host}/org:${org.toLowerCase()}`;
}
