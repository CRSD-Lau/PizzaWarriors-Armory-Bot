import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Inspect presentation templates without launching Discord or loading runtime configuration.
const commands = await readFile(new URL("../src/index.ts", import.meta.url), "utf8");
const card = await readFile(new URL("../src/card.ts", import.meta.url), "utf8");
assert.match(commands, /Items scored", value: String\(summary\.scoredItemCount\)/);
assert.match(card, /scoredItemCount\}<\/span>/);
assert.match(commands, /event-selected specs for the current Pizza Core raid/);
assert.doesNotMatch(commands, /Pizza Core ICC25/);
