import { expect, type Page } from '@playwright/test';

/**
 * Fill in the sign-in form and submit it from the keyboard.
 *
 * Under load, Playwright's Firefox driver sometimes delivers only the release half of a click:
 * the page sees `pointerup` and `mouseup` on the button, but no `mousedown`, `click` or
 * `submit`, so the form is never sent (7 of 405 runs in the re-review). A real click always
 * delivers both halves. Enter submits the same form through the same submit button.
 */
export async function submitSignIn(page: Page, identifier: string) {
	const field = page.getByLabel('Handle or DID');
	await field.fill(identifier);
	// Enter submits only through an enabled submit button, which waits for OAuth to initialise.
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
	await field.press('Enter');
}
