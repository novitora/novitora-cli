// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import type { NovitoraEvent } from "@novitora/sdk/node";
import { count, duration } from "./words.js";

/** What the program writes to. */
export interface Screen {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** The width of the terminal, or undefined where a line cannot renew itself, such as in a log. */
  width?: () => number | undefined;
}

/** How often a line in a log says how far it is. */
const LOG_EVERY_MS = 60_000;
/** How often the line of a terminal is written anew. */
const DRAW_EVERY_MS = 250;
const CLEAR = "\r\u001b[2K";
/** Before this many are done, nobody can tell how long the others take. */
const ENOUGH_TO_GUESS = 5;

/** One line that says how far the work is. It renews itself on a terminal, and comes once a minute in a log. */
export class Progress {
  total = 0;
  /** Results that were here before. They say nothing about how long the others take. */
  kept = 0;
  done = 0;
  failed = 0;
  /** What it does while nothing runs, such as looking for new files. */
  idle = "";
  private jobs = 0;
  /** The requests that went wrong and are tried again. */
  private readonly repeats = new Set<number>();
  private isResting = false;
  /** Time in which something was at work: not while it waits for files, for a limit or for the network. */
  private worked = 0;
  private counted = 0;
  private isShown = false;
  private last = "";
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly screen: Screen,
    private readonly now: () => number = () => performance.now(),
  ) {}

  private get width(): number | undefined {
    return this.screen.width?.();
  }

  get running(): number {
    return this.jobs;
  }
  set running(jobs: number) {
    this.count();
    this.jobs = jobs;
  }

  private count(): void {
    const now = this.now();
    if (this.jobs > 0 && !this.isResting) this.worked += now - this.counted;
    this.counted = now;
  }

  /** A run of one file says nothing: it is done, or it is not. */
  start(): void {
    if (this.timer) return;
    const isTerminal = this.width !== undefined;
    this.timer = setInterval(() => (isTerminal ? this.draw() : this.log()), isTerminal ? DRAW_EVERY_MS : LOG_EVERY_MS);
    // It is never the reason that the program goes on.
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.clear();
  }

  /** What the library says about its work. */
  hear(event: NovitoraEvent): void {
    if (event.type === "retry") this.repeats.add(event.call_id);
    else if (event.type === "call") this.repeats.delete(event.call_id);
  }

  rest(isResting: boolean): void {
    this.count();
    this.isResting = isResting;
  }

  text(): string {
    const left = this.total - this.done - this.failed;
    const parts = [`${count(this.kept + this.done)} done`];
    if (this.failed > 0) parts.push(`${count(this.failed)} failed`);
    if (left <= 0 && this.idle) return [...parts, this.idle].join("   ");
    parts.push(`${count(this.running)} running`);
    if (this.repeats.size > 0) parts.push(`${count(this.repeats.size)} trying again`);
    const ended = this.done + this.failed;
    this.count();
    if (!this.isResting && ended >= ENOUGH_TO_GUESS && left > 0)
      parts.push(`${duration((this.worked / ended) * left)} left`);
    else if (left > 0) parts.push(`${count(left)} left`);
    return parts.join("   ");
  }

  /** The same places to write to, which keep clear of the line. */
  around<T extends Screen>(screen: T): T {
    const besides = (write: (text: string) => void) => (text: string) => {
      const wasShown = this.isShown;
      this.clear();
      write(text);
      if (wasShown) this.draw();
    };
    return { ...screen, stdout: besides(screen.stdout), stderr: besides(screen.stderr) };
  }

  private clear(): void {
    if (this.isShown) this.screen.stderr(CLEAR);
    this.isShown = false;
  }

  private draw(): void {
    // The last column stays free: some terminals begin a new line there.
    const text = this.text().slice(0, Math.max(1, (this.width ?? 80) - 1));
    this.screen.stderr(`${CLEAR}${text}`);
    this.isShown = true;
  }

  private log(): void {
    const text = this.text();
    // While it only looks for new files, a log would fill with the same line.
    if (this.idle && text === this.last) return;
    this.last = text;
    this.screen.stderr(`novitora: ${text.replaceAll("   ", ", ")}\n`);
  }
}
