/** Version prefix for every IOK-HRMS REST route. Changing it is a breaking change. */
export const API_VERSION = 'v1';

/** Global route prefix without a leading slash (Nest `setGlobalPrefix` format). */
export const API_GLOBAL_PREFIX = `api/${API_VERSION}`;

/** Absolute path prefix used by clients, e.g. `/api/v1`. */
export const API_BASE_PATH = `/${API_GLOBAL_PREFIX}`;
