// Author and last modified by: Neil Mitchell.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { dispatch, retryable, selectPhase, schedulerCli, remindersConfigured, scheduledErrorDiagnostic } from "./pizza-core-scheduler.mjs";
import { providerRequest } from "./pizza-core-rollover.mjs";

for (const [unsigned, attendee, expected] of [[true, true, true], [true, false, false], [false, true, false]]) {
  test(`read-only reminder status requires both 30-minute settings: ${unsigned}/${attendee}`, () => {
    assert.equal(remindersConfigured({ currentEvent: { reminder: { explicitThirtyMinuteUnsigned: unsigned, explicitThirtyMinuteAttendee: attendee } } }), expected);
    assert.equal(remindersConfigured({}), false);
  });
}

// This file contains only inert synthetic bindings; no local production config or credentials.
const raw = JSON.parse(await readFile(new URL("../config.pizza-core.example.json", import.meta.url), "utf8"));
const dates = [
  ["2026-09-05T02:00:00Z", "start-native"], ["2026-09-05T02:30:00Z", "start-native"],
  ["2026-09-05T02:30:01Z", null], ["2026-09-05T06:00:00Z", "apply"],
  ["2026-09-05T18:00:00Z", "apply"], ["2026-09-05T18:00:01Z", null],
  ["2026-11-07T03:00:00Z", "start-native"], ["2026-11-07T07:00:00Z", "apply"],
  ["2027-03-20T02:00:00Z", "start-native"], ["2027-03-20T06:00:00Z", "apply"],
  ["2026-09-02T06:00:00Z", null], ["2026-09-04T02:00:00Z", null]
];
for (const [at, command] of dates) test(`dispatch real calendar ${at} => ${command}`, () => assert.equal(selectPhase(raw, at).command, command));

test("configured holiday weekends are successful scheduler no-ops after the Dec 18 cycle completed", async () => {
  const holidays = structuredClone(raw);
  holidays.skippedDates = ["2026-12-25", "2027-01-01"];
  for (const at of ["2026-12-26T03:00:00Z", "2026-12-26T07:00:00Z", "2027-01-02T03:00:00Z", "2027-01-02T07:00:00Z"]) {
    const phase = selectPhase(holidays, at);
    assert.equal(phase.command, null);
    assert.equal(phase.date, "2026-12-18");
    const result = await dispatch(holidays, "unused.json", {
      clock: () => at,
      readJournal: async () => ({ cycles: { "2026-12-18": { phase: "complete" } } }),
      invoke: () => assert.fail("configured skip must not invoke a provider"),
    });
    assert.equal(result.outcome, "scheduled-noop");
    assert.equal(result.ok, true);
  }
  assert.equal(selectPhase(holidays, "2027-01-09T03:00:00Z").command, "start-native");
  assert.equal(selectPhase(holidays, "2027-01-09T07:00:00Z").command, "apply");
});

test("off-window boot before first raid never invokes provider code", async () => {
  const result = await dispatch(raw, "unused.json", { clock: () => "2026-09-02T06:00:00Z", invoke: () => assert.fail("unexpected invocation") });
  assert.equal(result.outcome, "scheduled-noop");
});
test("late boot reports incomplete cycle, but does not backfill", async () => {
  const result = await dispatch(raw, "unused.json", { clock: () => "2026-09-06T06:00:00Z", readJournal: async () => ({ cycles: {} }), invoke: () => assert.fail("unexpected invocation") });
  assert.equal(result.outcome, "missed-window-needs-review");
  assert.equal(result.ok, false);
});
test("completed prior occurrence is a no-op after recovery window", async () => {
  const result = await dispatch(raw, "unused.json", { clock: () => "2026-09-06T06:00:00Z", readJournal: async () => ({ cycles: { "2026-09-04": { phase: "complete" } } }) });
  assert.equal(result.outcome, "scheduled-noop");
});
test("transient failure is bounded and retried via runner without simulated clock", async () => {
  let calls = 0;
  const result = await dispatch(raw, "profile.json", { clock: () => "2026-09-05T06:00:00Z", sleep: async () => {}, invoke: async (args) => {
    assert.deepEqual(args, ["apply", "--config", "profile.json"]);
    calls++;
    throw Object.assign(new Error("withheld"), { code: "PROVIDER_HTTP_ERROR", uncertain: true, details: { method: "GET", status: 503 } });
  } });
  assert.equal(calls, 3);
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 3);
});
test("uncertain create and permanent drift never retry", async () => {
  for (const error of [{ code: "CREATE_OUTCOME_UNCERTAIN" }, { code: "EVENT_DRIFT" }, { code: "PROVIDER_HTTP_ERROR", uncertain: true, details: { status: 503 } }, { code: "PROVIDER_HTTP_ERROR", uncertain: false, details: { method: "POST", status: 429 } }, { code: "ROLLOVER_LOCKED" }]) {
    let calls = 0;
    const result = await dispatch(raw, "profile.json", { clock: () => "2026-09-05T06:00:00Z", invoke: async () => { calls++; throw error; } });
    assert.equal(calls, 1);
    assert.equal(result.ok, false);
    assert.equal(retryable(error), false);
  }
});
test("scheduler retains the allowlisted predecessor disposition without changing runner success", async () => {
  const result = await dispatch(raw, "profile.json", {
    clock: () => "2026-09-05T06:00:00Z",
    invoke: async () => ({ ok: true, outcome: "rolled-over", previous: { disposition: "confirmed-missing" } }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "rolled-over");
  assert.equal(result.previousDisposition, "confirmed-missing");
});
test("scheduled error diagnostic keeps only allowlisted normalized details", () => {
  const diagnostic = scheduledErrorDiagnostic({
    code: "PROVIDER_HTTP_ERROR",
    message: "token=not-safe",
    details: {
      method: "GET", status: 503,
      endpoint: "/api/v10/guilds/100000000000000001/scheduled-events/100000000000000002?token=not-safe",
      phase: "close-pending", mismatches: ["title", "discord.coreRolePing", "payload=not-safe"],
      previousNativeCalendar: { outcome: "completed", message: "not-safe" }, payload: { secret: "not-safe" },
    },
  });
  assert.deepEqual(diagnostic, {
    code: "PROVIDER_HTTP_ERROR", method: "GET", status: 503,
    endpoint: "/api/v10/guilds/:id/scheduled-events/:id", phase: "close-pending",
    previousNativeOutcome: "completed", mismatches: ["title", "discord.coreRolePing"],
  });
});
test("scheduled error diagnostic rejects unknown values instead of persisting them", () => {
  assert.deepEqual(scheduledErrorDiagnostic({
    code: "PROVIDER_SECRET", details: { method: "TRACE", status: 418, endpoint: "/private/token-value", phase: "raw-message", mismatches: ["unknown"] },
  }), {});
});
test("failed scheduled run persists the redacted diagnostic instead of raw error data", async () => {
  const result = await dispatch(raw, "profile.json", {
    clock: () => "2026-09-05T06:00:00Z",
    invoke: async () => {
      throw { code: "PROVIDER_HTTP_ERROR", message: "api key=not-safe", details: {
        method: "POST", status: 429, endpoint: "/api/v4/servers/sensitive/channels/private/event?apiKey=not-safe",
        previousNativeCalendar: { outcome: "already-completed", message: "not-safe" }, body: { token: "not-safe" }, retryAfterSeconds: 70,
      } };
    },
  });
  assert.deepEqual(result.diagnostic, {
    code: "PROVIDER_HTTP_ERROR", method: "POST", status: 429,
    endpoint: "/api/v4/servers/:id/channels/:id/event",
    previousNativeOutcome: "already-completed",
  });
  assert.equal(result.code, "PROVIDER_HTTP_ERROR");
  assert.equal(result.previousNativeOutcome, "already-completed");
  assert.equal(JSON.stringify(result).includes("not-safe"), false);
});

for (const method of ["GET", "POST", "PATCH"]) {
  for (const failure of ["transport", "body", "server"]) {
    test(`actual ${method} ${failure} failure retries only a read`, async () => {
      let providerError;
      try {
        await providerRequest("https://discord.com/api/v10/guilds/100000000000000001/scheduled-events", {
          method,
          fetchImpl: async () => {
            if (failure === "transport") throw new Error("offline");
            if (failure === "body") return { ok: true, headers: new Headers(), text: async () => { throw new Error("body disconnected"); } };
            return new Response('{"message":"temporary failure"}', { status: 503 });
          },
        });
        assert.fail("Expected a provider failure");
      } catch (error) {
        providerError = error;
      }
      assert.equal(providerError.uncertain, true);
      assert.equal(providerError.details.method, method);
      assert.equal(retryable(providerError), method === "GET");
      let calls = 0;
      const result = await dispatch(raw, "profile.json", {
        clock: () => "2026-09-05T06:00:00Z",
        sleep: async () => {},
        invoke: async () => {
          calls++;
          if (calls === 1) throw providerError;
          return { ok: true, outcome: "verified-noop" };
        },
      });
      assert.equal(calls, method === "GET" ? 2 : 1);
      assert.equal(result.ok, method === "GET");
    });
  }
}
test("partial native end remains partial, never reported complete", async () => {
  const result = await dispatch(raw, "profile.json", { clock: () => "2026-09-05T06:00:00Z", invoke: async () => ({ ok: false, outcome: "rolled-over-native-end-pending" }) });
  assert.equal(result.ok, false);
  assert.equal(result.outcome, "rolled-over-native-end-pending");
});
test("a retry cannot cross a recovery window or change occurrence", async () => {
  const times = ["2026-09-05T02:29:59Z", "2026-09-05T02:29:59Z", "2026-09-05T02:30:01Z"];
  let calls = 0;
  const result = await dispatch(raw, "profile.json", { clock: () => times.shift(), sleep: async () => {}, invoke: async () => { calls++; throw { code: "PROVIDER_HTTP_ERROR", details: { method: "GET", status: 429 } }; } });
  assert.equal(calls, 1);
  assert.equal(result.outcome, "recovery-window-expired");
});
test("scheduler CLI rejects --at before reading or writing anything", async () => {
  await assert.rejects(schedulerCli(["--at", "2026-09-05T06:00:00Z"]), /Unsupported scheduler option/);
});
