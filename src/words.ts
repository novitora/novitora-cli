// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
/** `4,812`: the same on every machine, whatever its language is. */
export const count = (value: number): string => value.toLocaleString("en-US");

export const plural = (value: number, one: string): string => `${count(value)} ${one}${value === 1 ? "" : "s"}`;

const UNITS = ["bytes", "KB", "MB", "GB", "TB"];
export const bytes = (value: number): string => {
  let at = 0;
  let left = value;
  for (; left >= 1000 && at < UNITS.length - 1; at++) left /= 1024;
  if (at === 0) return plural(value, "byte");
  return `${left < 10 ? left.toFixed(1).replace(/\.0$/, "") : count(Math.round(left))} ${UNITS[at]}`;
};

/** `about 22 minutes`, for people: nobody needs the seconds of an hour. */
export const duration = (ms: number): string => {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `about ${plural(seconds, "second")}`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${plural(minutes, "minute")}`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `about ${plural(hours, "hour")}` : `about ${plural(Math.round(hours / 24), "day")}`;
};

/** `14:05`, or with the day when that is another one. By the clock and the place of this machine. */
export const moment = (time: number, now = Date.now()): string => {
  const pad = (value: number) => String(value).padStart(2, "0");
  const day = (one: Date) => `${one.getFullYear()}-${pad(one.getMonth() + 1)}-${pad(one.getDate())}`;
  const then = new Date(time);
  const clock = `${pad(then.getHours())}:${pad(then.getMinutes())}`;
  return day(then) === day(new Date(now)) ? clock : `${day(then)} ${clock}`;
};
