// Author: Neil Mitchell
// Last Modified By: Neil Mitchell
import assert from "node:assert/strict";
import test from "node:test";
import { isPizzaCoreEventTitle } from "../src/raider-state.js";

test("ready checks recognize current and historical Pizza Core signup titles", () => {
  for (const title of [
    "Pizza Core — RS25HC → ICC25", "Pizza Core - RS25 HC -> ICC25",
    "PIZZA CORE RS25HC ICC25", "Pizza Core — RS25 Normal → ICC25",
    "Pizza Core ICC25", "Pizza Core ICC25 next",
  ]) assert.equal(isPizzaCoreEventTitle(title), true, title);
});

test("ready checks exclude other groups, raids and ambiguous combined events", () => {
  for (const title of [
    "Other Core — RS25HC → ICC25", "Pizza Core — RS25HC", "Pizza Core RS25HC ICC10",
    "Pizza Core RS10 ICC25", "Pizza Core — RS25 Normal → ICC25 backup", "ICC25",
  ]) assert.equal(isPizzaCoreEventTitle(title), false, title);
});
