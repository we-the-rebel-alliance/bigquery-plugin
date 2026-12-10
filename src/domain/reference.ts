// The validated reference shapes a call names, and the patterns that keep them out of `message` and `next` (design
// §5.6): a name is shown only when it fits its own pattern.

/** A Google Cloud project id: 6 to 30 characters, or a domain-scoped `example.com:project` one. */
export const PROJECT_ID = /^(?:[a-z][a-z0-9.-]{0,61}[a-z0-9]:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
/** A BigQuery location. */
export const LOCATION = /^[A-Za-z0-9-]{2,64}$/;
