/**
 * The push pilot build (`vite build --mode pilot`, docs/push-pilot.md): a separate deployment
 * marked as the pilot. Outside it these keep lumilumi as it is.
 */
export const pushPilot: boolean = __PUSH_PILOT__;

/** The gateway the settings page offers in the pilot build: an origin, or "" (none). */
export const pilotGateway: string = __PUSH_PILOT_GATEWAY__;

/** The document title. */
export const appTitle = pushPilot ? "Lumilumi (push pilot)" : "Lumilumi";
