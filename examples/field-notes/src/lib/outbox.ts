import { createOutbox, type AtprotoOutbox } from 'local-atproto';
// The browser contract suite imports this dev module, not a production route.
export { createOutbox } from 'local-atproto';

import { validateFieldNotesRecord } from './validation.js';

export const ACTIVE_WORKSPACE_KEY = 'field-notes-active-workspace';

let instance: Promise<AtprotoOutbox> | undefined;

export function getOutbox(
	onStorageEvent?: (type: 'storage-blocked' | 'storage-closed') => void
): Promise<AtprotoOutbox> {
	instance ??= createOutbox({
		namespace: 'dev.flo-bit.fieldNotes',
		validateRecord: validateFieldNotesRecord,
		...(onStorageEvent ? { onStorageEvent } : {})
	}).catch((error) => {
		instance = undefined;
		throw error;
	});
	return instance;
}
