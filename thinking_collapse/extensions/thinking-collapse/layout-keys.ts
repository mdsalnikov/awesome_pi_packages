/**
 * Ctrl+letter and Alt+letter on a non-Latin keyboard layout.
 *
 * Without the Kitty keyboard protocol pi asks the terminal for xterm's modifyOtherKeys. The
 * terminal then reports Ctrl+T as `CSI 27;5;<key>~`, where <key> is the character of the *current*
 * layout: on the Russian layout Ctrl+T arrives as `CSI 27;5;1077~` (е) and Ctrl+O as
 * `CSI 27;5;1097~` (щ). pi matches Latin codepoints and ignores the key. The same happens to every
 * other Ctrl and Alt shortcut, ctrl+c included.
 *
 * The listener swaps the layout character for the Latin letter on the same physical key, and pi's
 * own keybindings apply. Only a sequence that names a Cyrillic letter together with a modifier is
 * rewritten. Plain typing never produces such sequences, so text input is not affected.
 */

/** Letter rows of the Russian (ЙЦУКЕН) layout against QWERTY, by physical key. */
const ROWS: ReadonlyArray<readonly [cyrillic: string, latin: string]> = [
	["йцукенгшщз", "qwertyuiop"],
	["фывапролд", "asdfghjkl"],
	["ячсмить", "zxcvbnm"],
];

function buildTable(): Map<number, number> {
	const table = new Map<number, number>();
	for (const [cyrillic, latin] of ROWS) {
		if (cyrillic.length !== latin.length) throw new Error(`Layout row lengths differ: ${cyrillic}`);
		for (let i = 0; i < latin.length; i++) {
			table.set(cyrillic.codePointAt(i) ?? 0, latin.codePointAt(i) ?? 0);
		}
	}
	return table;
}

const TO_LATIN = buildTable();

/** xterm modifyOtherKeys: `CSI 27 ; modifiers ; key ~`. Modifiers are 1 + shift + 2*alt + 4*ctrl. */
const MODIFY_OTHER_KEYS = /^\x1b\[27;(\d+);(\d+)~$/;
/** Kitty keyboard protocol without alternate keys: `CSI key ; modifiers u`. */
const KITTY = /^\x1b\[(\d+);(\d+)u$/;
/** A key pressed without Ctrl, Alt or Super: text, not a shortcut. */
const NO_MODIFIERS = 1;
const BRACKETED_PASTE_START = "\x1b[200~";

/** The same key sequence with the Latin letter, or undefined when there is nothing to rewrite. */
export function rewriteLayoutKey(data: string): string | undefined {
	// Pasted text is content, not a key.
	if (data.includes(BRACKETED_PASTE_START)) return undefined;

	const modifyOtherKeys = MODIFY_OTHER_KEYS.exec(data);
	const kitty = modifyOtherKeys ? undefined : KITTY.exec(data);
	if (!modifyOtherKeys && !kitty) return undefined;

	// modifyOtherKeys names the modifiers first, Kitty names the key first.
	const modifiers = Number(modifyOtherKeys ? modifyOtherKeys[1] : kitty?.[2]);
	const key = Number(modifyOtherKeys ? modifyOtherKeys[2] : kitty?.[1]);
	const latin = TO_LATIN.get(key);
	if (latin === undefined || modifiers === NO_MODIFIERS) return undefined;

	return modifyOtherKeys ? `\x1b[27;${modifiers};${latin}~` : `\x1b[${latin};${modifiers}u`;
}
