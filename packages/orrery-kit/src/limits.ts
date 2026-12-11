/** The largest delay setTimeout honours (2^31 - 1); larger values are clamped to 1 ms. Also Valkey's safe PX cap. */
export const MAX_TIMER_MS = 2_147_483_647;

/** Default lifetime of a single-use link URL. */
export const DEFAULT_LINK_TTL_MS = 900_000;

/** Default lifetime of each phase (identity, backend) of an in-progress link flow. */
export const DEFAULT_LINK_FLOW_TTL_MS = 600_000;
