// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { quotable, UsageError } from "../inputs.js";
import { EXIT_FAILED, EXIT_OK, type Io, say } from "../run.js";
import { deliver, lineOf } from "./deliver.js";
import { EVENTS, sampleEvent, TEST_EVENT } from "./events.js";
import { nearAddress } from "./near.js";
import { settingsOf } from "./settings.js";

export interface TriggerFlags {
  to?: string;
  code?: string;
  late?: boolean;
  twice?: boolean;
  wrongSignature?: boolean;
}

/** Hands a made-up event to a program nearby. It asks the API nothing and needs no key. */
export const trigger = async (
  name: string | undefined,
  flags: TriggerFlags,
  { io, env, signal }: { io: Io; env: Record<string, string | undefined>; signal: AbortSignal },
): Promise<number> => {
  const type = name ?? (flags.code === undefined ? "job.succeeded" : "job.failed");
  const types = [...EVENTS, TEST_EVENT];
  if (!types.includes(type))
    throw new UsageError(`There is no event "${quotable(type)}". There are ${types.join(", ")}.`);
  if (flags.code !== undefined && type !== "job.failed")
    throw new UsageError("--code says why a job failed, so it goes with job.failed.");
  const code = flags.code ?? "file_damaged";
  if (!/^[a-z][a-z0-9_]*$/.test(code)) throw new UsageError("--code is a code such as password_required.");
  const given = flags.to === undefined ? undefined : await nearAddress(flags.to);
  const { secret, to, isNew } = await settingsOf(env);
  const tellSecret = () => io.stderr(`Secret for this computer: ${secret}   (set it as NOVITORA_WEBHOOK_SECRET)\n`);
  if (isNew) tellSecret();
  if (!given && to === undefined)
    throw new UsageError("Say with --to where your program listens, such as --to localhost:3000/novitora.");
  const url = given ?? (await nearAddress(to as string));

  if (!given) say(io, `hands it to ${quotable(url.href)}, as the last \`listen\` did.`);
  const event = sampleEvent(type, { code, isLate: flags.late === true, now: Date.now() });
  // Of another secret, so everything about it is right but that.
  const signs = flags.wrongSignature ? `whsec_${Buffer.alloc(32).toString("base64")}` : secret;
  const statuses: (number | null)[] = [];
  for (let count = flags.twice ? 2 : 1; count > 0; count--) {
    const outcome = await deliver(event, { url, secret: signs, signal });
    io.stdout(lineOf(event, outcome));
    statuses.push(outcome.status);
  }
  const isTaken = statuses.every((one) => one !== null && one >= 200 && one < 300);
  // No other answer says so: a 404 comes from an address with a slip in it.
  const isRefused = statuses.every((one) => one !== null && [400, 401, 403].includes(one));
  if (flags.wrongSignature) {
    if (isTaken)
      say(
        io,
        "your program took an event with a wrong signature. Anybody could send it one, so it has to check them first.",
      );
    else if (isRefused) say(io, "that is right: the signature was wrong, and your program refused the event.");
    else if (!statuses.includes(null)) say(io, "a program that checks the signature answers 400, 401 or 403 here.");
    return isRefused ? EXIT_OK : EXIT_FAILED;
  }
  if (isTaken && flags.twice) say(io, `both calls had the id ${event.id}. Your program has to count that event once.`);
  // The usual reason, on the first day.
  if (!isNew && isRefused) tellSecret();
  return isTaken ? EXIT_OK : EXIT_FAILED;
};
