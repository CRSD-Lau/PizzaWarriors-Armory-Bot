#!/usr/bin/env node
// Author and last modified by: Neil Mitchell.
// Windows owns the timer. This dispatcher never creates its own provider objects.
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { buildPlan, runCli, validateConfig } from "./pizza-core-rollover.mjs";

const DEFAULT_CONFIG = resolve(dirname(fileURLToPath(import.meta.url)), "..", "config.pizza-core.local.json");

const SAFE_HTTP_METHODS = new Set(["GET", "POST", "PATCH", "DELETE"]);
const SAFE_HTTP_STATUSES = new Set([400, 401, 403, 404, 405, 408, 409, 410, 412, 415, 422, 423, 429, 500, 502, 503, 504]);
const SAFE_ERROR_CODES = new Set([
  "BOT_IDENTITY_CHANGED", "CHECKPOINT_CONFIG_CHANGED", "CLOSE_NOT_VERIFIED", "COMPETING_RECURRENCE",
  "CORE_ROLE_DRIFT", "CREATE_OUTCOME_UNCERTAIN", "DUPLICATE_NATIVE_EVENT", "DUPLICATE_OCCURRENCE",
  "EVENT_DRIFT", "EVENT_PAGINATION_LIMIT", "EVENT_PAGINATION_UNCERTAIN", "FORUM_DRIFT", "FORUM_TAG_DRIFT",
  "JOURNAL_OCCURRENCE_CONFLICT", "MISSING_CREDENTIAL", "MISSING_THREAD_PERMISSION", "MISSING_VOICE_EVENT_PERMISSION",
  "NATIVE_CHECKPOINT_CHANGED", "NATIVE_CHECKPOINT_INVALID", "NATIVE_CREATE_OUTCOME_UNCERTAIN", "NATIVE_EVENT_CAPACITY",
  "NATIVE_EVENT_DRIFT", "NATIVE_EVENT_MISSING", "NATIVE_JOURNAL_CONFLICT", "NATIVE_OCCURRENCE_ID_CHANGED",
  "NATIVE_STATUS_NOT_VERIFIED", "NETWORK_OUTCOME_UNCERTAIN", "NOT_ACTIVATED", "OCCURRENCE_ID_CHANGED",
  "ORPHAN_NATIVE_EVENT", "OUTSIDE_NATIVE_START_WINDOW", "OUTSIDE_ROLLOVER_WINDOW", "PREDECESSOR_NOT_FOUND",
  "PREDECESSOR_MISSING_UNVERIFIED", "PREDECESSOR_ABSENCE_CHANGED", "RECOVERY_PREDECESSOR_CHANGED",
  "RECOVERY_CHECKPOINT_REQUIRED", "OUTSIDE_RECOVERY_WINDOW", "INVALID_RECOVERY_DATE",
  "PROVIDER_HTTP_ERROR", "RATE_LIMIT_WAIT_EXCEEDED", "LONG_PROVIDER_COOLDOWN", "ROLE_BINDING_CHANGED", "ROLLOVER_LOCKED", "SCHEDULE_CHANGED",
  "STATE_MISMATCH", "TIMEZONE_ALIGNMENT_CHANGED", "UNEXPECTED_NATIVE_RESPONSE", "UNEXPECTED_PROVIDER_RESPONSE",
  "UNSIGNED_AUDIENCE_NOT_VERIFIED", "VOICE_CHANNEL_DRIFT",
]);
const SAFE_PHASES = new Set(["planned", "created", "verified", "complete", "create-uncertain", "close-pending", "native-end-pending"]);
const SAFE_NATIVE_OUTCOMES = new Set(["no-managed-calendar", "confirmed-missing", "never-started", "already-completed", "canceled-preserved", "completed", "end-pending"]);
const SAFE_PREDECESSOR_DISPOSITIONS = new Set(["confirmed-missing", "locked-and-archived"]);
const SAFE_MISMATCHES = new Set([
  "serverId", "channelId", "startTime", "title", "templateId", "leaderId", "roles.count", "roles.Tanks", "roles.Melee", "roles.Ranged", "roles.Healers", "advancedSettings.forum_tags",
  "advancedSettings.allowed_roles", "advancedSettings.banned_roles", "advancedSettings.duration", "advancedSettings.limit",
  "advancedSettings.reminder", "advancedSettings.deadline", "advancedSettings.deletion", "advancedSettings.opt_out",
  "advancedSettings.mentions", "announcements.count", "announcements.channel", "announcements.time", "announcements.message",
  "advancedSettings.bench_overflow", "advancedSettings.queue_bench", "advancedSettings.lock_at_limit", "advancedSettings.delete_thread", "advancedSettings.disable_archiving", "advancedSettings.vacuum", "advancedSettings.create_discordevent",
  "description", "endTime", "eventId", "discord.threadIdentity", "discord.starterAuthor", "discord.appliedTags",
  "discord.successorNotOpen", "discord.coreRolePing", "guild_id", "creator_id", "name", "entity_type", "privacy_level",
  "channel_id", "scheduled_start_time", "scheduled_end_time", "entity_metadata", "recurrence_rule", "status", "id",
]);
const SAFE_ENDPOINTS = [
  [/^\/api\/v10\/users\/@me$/, "/api/v10/users/@me"],
  [/^\/api\/v10\/guilds\/[^/]+\/roles$/, "/api/v10/guilds/:id/roles"],
  [/^\/api\/v10\/guilds\/[^/]+\/members\/[^/]+$/, "/api/v10/guilds/:id/members/:id"],
  [/^\/api\/v10\/guilds\/[^/]+\/scheduled-events\/[^/]+$/, "/api/v10/guilds/:id/scheduled-events/:id"],
  [/^\/api\/v10\/guilds\/[^/]+\/scheduled-events$/, "/api/v10/guilds/:id/scheduled-events"],
  [/^\/api\/v10\/channels\/[^/]+\/messages\/[^/]+$/, "/api/v10/channels/:id/messages/:id"],
  [/^\/api\/v10\/channels\/[^/]+$/, "/api/v10/channels/:id"],
  [/^\/api\/v4\/events\/[^/]+$/, "/api/v4/events/:id"],
  [/^\/api\/v4\/servers\/[^/]+\/events$/, "/api/v4/servers/:id/events"],
  [/^\/api\/v4\/servers\/[^/]+\/scheduledevents$/, "/api/v4/servers/:id/scheduledevents"],
  [/^\/api\/v4\/servers\/[^/]+\/channels\/[^/]+\/event$/, "/api/v4/servers/:id/channels/:id/event"],
];

function safeEndpoint(value) {
  if (typeof value !== "string") return undefined;
  let pathname;
  try { pathname = new URL(value, "https://redacted.invalid").pathname; } catch { return undefined; }
  return SAFE_ENDPOINTS.find(([pattern]) => pattern.test(pathname))?.[1];
}

export function scheduledErrorDiagnostic(error) {
  const details = error?.details && typeof error.details === "object" ? error.details : {};
  const diagnostic = {};
  if (SAFE_ERROR_CODES.has(error?.code)) diagnostic.code = error.code;
  if (SAFE_HTTP_METHODS.has(details.method)) diagnostic.method = details.method;
  if (SAFE_HTTP_STATUSES.has(details.status)) diagnostic.status = details.status;
  const endpoint = safeEndpoint(details.endpoint);
  if (endpoint) diagnostic.endpoint = endpoint;
  if (SAFE_PHASES.has(details.phase)) diagnostic.phase = details.phase;
  const previousNativeOutcome = details.previousNativeCalendar?.outcome;
  if (SAFE_NATIVE_OUTCOMES.has(previousNativeOutcome)) diagnostic.previousNativeOutcome = previousNativeOutcome;
  const mismatches = Array.isArray(details.mismatches) ? [...new Set(details.mismatches.filter((item) => SAFE_MISMATCHES.has(item)))].slice(0, 12) : [];
  if (mismatches.length) diagnostic.mismatches = mismatches;
  return diagnostic;
}

function safeNativeOutcome(value) {
  return SAFE_NATIVE_OUTCOMES.has(value) ? value : undefined;
}

export function selectPhase(config, at) {
  const plan = buildPlan(config, at);
  const late = Date.parse(at) / 1000 - plan.previous.start.epochSeconds;
  if (plan.previous.date < config.bootstrap.date) return { command: null, reason: "before-first-managed-raid" };
  if (late >= 0 && late <= config.nativeCalendar.startGraceMinutes * 60) return { command: "start-native", date: plan.previous.date };
  if (plan.due) return { command: "apply", date: plan.previous.date };
  return { command: null, reason: "outside-recovery-windows", date: plan.previous.date,
    lastEnd: plan.previous.end.utc, pastEndWindow: Date.parse(at) > (plan.previous.end.epochSeconds + config.rollover.maxLateMinutes * 60) * 1000 };
}

export function retryable(error) {
  // A failed read has no uncertain mutation to repeat. Mutations and errors
  // without an identified HTTP method must remain subject to reconciliation.
  if (error?.details?.method !== "GET") return false;
  if (error?.code === "NETWORK_OUTCOME_UNCERTAIN") return true;
  return error?.code === "PROVIDER_HTTP_ERROR" && (error.details?.status === 429 || error.details?.status >= 500);
}

export async function dispatch(config, configPath, { clock = () => new Date().toISOString(), invoke = runCli,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)), readJournal = async () => JSON.parse(await readFile(config.statePath, "utf8")) } = {}) {
  const initial = selectPhase(config, clock());
  if (!initial.command) {
    let missed = false;
    if (initial.pastEndWindow) {
      const state = await readJournal();
      missed = state.cycles?.[initial.date]?.phase !== "complete";
    }
    return { ok: !missed, outcome: missed ? "missed-window-needs-review" : "scheduled-noop", ...initial, attempts: 0 };
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    const phase = selectPhase(config, clock());
    if (phase.command !== initial.command || phase.date !== initial.date) return { ok: false, outcome: "recovery-window-expired", command: initial.command, attempts: attempt - 1 };
    try {
      // No --at is ever passed. The runner independently checks the actual clock,
      // activation, mutex and durable provider-specific create intents.
      const result = await invoke([phase.command, "--config", configPath]);
      return { ok: result.ok !== false && !result.requiresAttention && result.outcome !== "no-managed-native-event",
        outcome: result.outcome, command: phase.command, date: phase.date, attempts: attempt,
        previousEventId: result.previous?.eventId, nextEventId: result.next?.eventId,
        nativeEventId: result.nativeCalendar?.eventId ?? result.next?.nativeCalendar?.eventId,
        journalPhase: result.verification?.journal,
        ...(SAFE_PREDECESSOR_DISPOSITIONS.has(result.previous?.disposition) ? { previousDisposition: result.previous.disposition } : {}) };
    } catch (error) {
      if (!retryable(error) || attempt === 3) return { ok: false, outcome: "failed-needs-review", command: phase.command, date: phase.date,
        attempts: attempt, code: /^[A-Z0-9_]+$/.test(error.code ?? "") ? error.code : "UNEXPECTED_ERROR",
        previousNativeOutcome: safeNativeOutcome(error.details?.previousNativeCalendar?.outcome), diagnostic: scheduledErrorDiagnostic(error) };
      const waitMs = Math.max(attempt * 30_000, Number(error.details?.retryAfterSeconds ?? 0) * 1000 + 1000);
      if (!Number.isFinite(waitMs) || waitMs > 60_000) return { ok: false, outcome: "cooldown-needs-review", attempts: attempt,
        code: "LONG_PROVIDER_COOLDOWN", diagnostic: { code: "LONG_PROVIDER_COOLDOWN" } };
      await sleep(waitMs);
    }
  }
}

export function remindersConfigured(audit) {
  return audit.currentEvent?.reminder?.explicitThirtyMinuteUnsigned === true
    && audit.currentEvent.reminder.explicitThirtyMinuteAttendee === true;
}

async function saveStatus(config, result) {
  const record = { author: "Neil Mitchell", lastModifiedBy: "Neil Mitchell", recordedAt: new Date().toISOString(), ...result };
  const target = `${config.statePath}.scheduler-status.json`;
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(record, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  await rename(temp, target);
  await appendFile(`${config.statePath}.scheduler.log`, JSON.stringify(record) + "\n", { mode: 0o600 });
  return record;
}

export async function schedulerCli(args) {
  let configPath = DEFAULT_CONFIG;
  let check = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--config" && args[i + 1]) configPath = resolve(args[++i]);
    else if (args[i] === "--check") check = true;
    else throw new Error("Unsupported scheduler option. Simulated clocks are never accepted.");
  }
  const config = validateConfig(JSON.parse(await readFile(configPath, "utf8")));
  let result;
  if (check) {
    const audit = await runCli(["audit", "--config", configPath]);
    const allowedLegacyDrift = config.bootstrap.legacyPolicy && audit.currentEvent.eventId === config.bootstrap.eventId;
    const ok = audit.activationBlockers.length === 0 && audit.permissions.manageThreads && audit.permissions.view && audit.permissions.history
      && audit.nativeCalendar.voicePermissions.view && audit.nativeCalendar.voicePermissions.connect && audit.nativeCalendar.voicePermissions.createEvents
      && audit.raidHelperApiKeyPresent && audit.nativeRecurrence === "no-competing-schedule-found"
      && (audit.unsignedAudience.accepted === true || audit.unsignedAudience.verified === true)
      && audit.currentEvent.identityMismatches?.length === 0 && (allowedLegacyDrift || audit.currentEvent.policyMismatches?.length === 0);
    result = { ok: Boolean(ok), outcome: "read-only-scheduled-credential-check", mutations: 0,
      activationBlockers: audit.activationBlockers, audiencePolicy: config.unsignedAudiencePolicy.mode,
      currentEventId: audit.currentEvent.eventId, legacyPolicyPreserved: allowedLegacyDrift,
      reminderConfigured: remindersConfigured(audit) };
  } else result = await dispatch(config, configPath);
  return saveStatus(config, result);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const result = await schedulerCli(process.argv.slice(2));
    process.stdout.write(JSON.stringify(result) + "\n");
    if (!result.ok) process.exitCode = 3;
  } catch {
    // Never echo provider exceptions, credential values or raw rosters.
    process.stderr.write('Pizza Core scheduler failed before a safe receipt; inspect task history and journal.\n');
    process.exitCode = 1;
  }
}
