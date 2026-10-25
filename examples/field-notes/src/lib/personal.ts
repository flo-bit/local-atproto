// Minimal browser entry for the separate personal-data API and real generated schema.
// The existing Field Notes publication UI continues to use the explicit outbox.
export { openPersonalData } from 'local-atproto';
export { createAtcutePersonalConnection } from 'local-atproto/spaces';
export { ComExampleNote } from './personal-lexicons/index.js';
