// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { randomInt } from "node:crypto";
import type { Batch, components } from "@novitora/sdk/node";

type JobObject = components["schemas"]["Job"];
type FileObject = components["schemas"]["FileObject"];

/** What our server sends about a job or a batch. */
export interface Event {
  id: string;
  type: string;
  timestamp: string;
  data: JobObject | Batch;
}

/** Every kind of event that our server sends when something ends. */
export const EVENTS = ["job.succeeded", "job.failed", "job.canceled", "batch.finished", "batch.canceled"];
/** The one that somebody sends by hand, to try a webhook. */
export const TEST_EVENT = "webhook.test";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The event of a job or a batch that has ended. Its id is made from the other one, as on our server. */
export const eventOf = (kind: "job" | "batch", ended: JobObject | Batch): Event => ({
  id: `evt_${ended.id.slice(ended.id.indexOf("_") + 1)}`,
  type: `${kind}.${ended.status}`,
  timestamp: ended.finished_at as string,
  data: ended,
});

const SIGNS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const newId = (kind: string): string =>
  `${kind}_${Array.from({ length: 18 }, () => SIGNS[randomInt(SIGNS.length)]).join("")}`;

/** One of our public sample files, so the link in a sample opens. */
const LINK = "https://novitora.com/samples/offer.pdf";
const SIZE = 36_928;

/**
 * An event that is made up: nobody has its ids. `code` says why its job failed. `isLate` gives what our server sends when
 * it reaches a program only a day later: the files are deleted by then.
 */
export const sampleEvent = (
  type: string,
  { code, isLate, now }: { code: string; isLate: boolean; now: number },
): Event => {
  const end = now - (isLate ? DAY_MS + 60_000 : 0);
  const time = (seconds: number) => `${new Date(end + seconds * 1000).toISOString().slice(0, 19)}Z`;
  const [kind, word] = type === TEST_EVENT ? ["job", "succeeded"] : (type.split(".") as [string, string]);
  const id = newId(kind);
  const link = isLate ? null : LINK;
  const common = {
    id,
    tool: "convert",
    status: word,
    reference: "order-1042",
    flow: null,
    test: true,
    created_at: time(-4),
    started_at: time(-3),
    finished_at: time(0),
    expires_at: time(DAY_MS / 1000),
  };
  const event = (data: object): Event => ({
    id: `evt_${id.slice(id.indexOf("_") + 1)}`,
    type,
    timestamp: common.finished_at,
    data: data as Event["data"],
  });
  if (kind === "batch") {
    const done = word === "finished" ? 2 : 1;
    return event({
      ...common,
      counts: { total: 2, queued: 0, running: 0, succeeded: done, failed: 0, canceled: 2 - done },
      failures: [],
      download_url: word === "finished" ? link : null,
      credits: 0,
    });
  }
  const file = (name: string, content_type: string, more: Partial<FileObject>): FileObject => ({
    id: newId("file"),
    name,
    content_type,
    size: 48_213,
    status: isLate ? "deleted" : "ready",
    label: null,
    page: null,
    url: null,
    upload: null,
    error: null,
    created_at: common.created_at,
    expires_at: common.expires_at,
    ...more,
  });
  const works = word === "succeeded";
  const why = word === "canceled" ? "job_canceled" : code;
  const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  return event({
    ...common,
    progress: works ? 100 : null,
    options: { to: "pdf" },
    inputs: [file("offer.docx", docx, {})],
    input_count: 1,
    input_jobs: [],
    outputs: works
      ? [file("offer.pdf", "application/pdf", { size: SIZE, url: link, created_at: common.finished_at })]
      : [],
    output_count: works ? 1 : 0,
    download_url: works ? link : null,
    data: null,
    error: works
      ? null
      : {
          code: why,
          message: word === "canceled" ? "The job was canceled." : `This is a sample of a job that failed: ${why}.`,
          param: null,
          retryable: false,
          docs_url: `https://novitora.com/docs/api/errors/${why}`,
          request_id: newId("req"),
        },
    warnings: [],
    credits: 0,
    run_seconds: works ? 2.8 : null,
    batch_id: null,
    batch_index: null,
    delivery: null,
  });
};
