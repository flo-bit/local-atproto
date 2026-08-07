import { createOutbox, type AtprotoOutbox } from 'atproto-record-outbox';

export const ACTIVE_WORKSPACE_KEY = 'field-notes-active-workspace';

let instance: Promise<AtprotoOutbox> | undefined;

export function getOutbox(): Promise<AtprotoOutbox> {
	instance ??= createOutbox({ namespace: 'dev.flo-bit.fieldNotes' });
	return instance;
}
