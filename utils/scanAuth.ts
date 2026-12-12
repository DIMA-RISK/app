// Scan authorization statement. Stored verbatim with each signature, so wording changes
// never alter what someone already agreed to.
export function scanAuthorizationStatement(orgName: string, target: string): string {
  return (
    `I confirm that I am authorized by ${orgName || "my organization"} to request external security scanning of ${target}, ` +
    `that this address belongs to or is operated on behalf of ${orgName || "my organization"}, and that DIMA Risk may ` +
    `run non-destructive network scans against it (port and service discovery, TLS, web and DNS checks). ` +
    `I understand that scanning systems without the owner's permission may be unlawful, and that DIMA Risk relies on this confirmation.`
  );
}

export const SCAN_AUTH_NAME_MIN = 3;
