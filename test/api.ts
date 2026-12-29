// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { basename, extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32 } from "node:zlib";
import type { components } from "@novitora/sdk/node";

export type Job = components["schemas"]["Job"];
type FileObject = components["schemas"]["FileObject"];

/** A start as the API got it. */
export interface Start {
  tool: string;
  key: string;
  options: Record<string, unknown>;
  /** The name of each file, or the link or id that stood for it, behind its field. */
  files: [field: string, name: string][];
}
export interface Refusal {
  status: number;
  code: string;
  headers?: Record<string, string>;
}

const PICTURES = ["heic", "jpg", "png", "webp"];
const FORMATS: Record<string, string[]> = {
  docx: ["pdf", "txt"],
  heic: ["jpg", "png", "webp"],
  jpg: ["pdf", "png", "webp"],
  md: ["docx", "pdf"],
  pdf: ["docx", "jpg", "png"],
  png: ["jpg", "pdf", "webp"],
  webp: ["jpg", "webp"],
};
/** The API's one name for a format that has several. */
const formatOf = (text: string): string => (text === "jpeg" ? "jpg" : text);

const field = (name: string, accepts: string[], min_files = 1, max_files = 1) => ({
  name,
  accepts,
  min_files,
  max_files,
  required: min_files > 0,
});
type Field = ReturnType<typeof field>;
const PRICE = { credits: 1, extra_credits: 1, unit: "run_minute" as string | null, unit_size: 1 as number | null };
/** Two credits for the first minute, as between Word and PDF. */
const isDear = (from: string | undefined, to: unknown): boolean => from === "md" && to === "pdf";
const tool = (name: string, file_fields: Field[], options: string[] = [], required: string[] = [], more = {}) => {
  const plain = (names: string[]) => Object.fromEntries(names.map((one) => [one, { type: "string" }]));
  const needed = [...file_fields.filter((one) => one.required).map((one) => one.name), ...required];
  const names = [...file_fields.map((one) => one.name), ...options, ...required, "file_name"];
  return {
    name,
    title: `About ${name}`,
    description: `What ${name} does.`,
    returns_files: true,
    returns_data: false,
    price: PRICE,
    max_run_seconds: 900,
    file_fields,
    needs_one_of: [] as string[],
    input_schema: { type: "object", additionalProperties: false, required: needed, properties: plain(names) },
    settings_schema: {
      type: "object",
      additionalProperties: false,
      properties: plain(["password", "reference", "max_credits"]),
    },
    docs_url: `https://novitora.com/docs/api/tools/${name}`,
    ...more,
  };
};
const TOOLS = [
  tool("add-subtitles", [field("file", ["mp4"]), field("subtitles", ["srt"])]),
  // Newer than this command line: its main field has a name of its own.
  tool("blur-faces", [field("video", ["mp4"])]),
  tool("capture-webpage", [], [], ["url"]),
  tool("clean-audio", [field("file", ["mp3"])], ["loudness"], [], { needs_one_of: ["loudness"] }),
  tool("compress-image", [field("file", PICTURES)], ["quality"]),
  tool(
    "convert",
    [field("file", Object.keys(FORMATS), 0), field("files", PICTURES, 0, 50)],
    ["dpi", "from_format"],
    ["to"],
    {
      needs_one_of: ["file", "files"],
    },
  ),
  tool("draw-chart", [field("logo", PICTURES, 0)], ["title"]),
  tool("file-info", [field("file", Object.keys(FORMATS))], [], [], { returns_files: false, returns_data: true }),
  tool("read-statement", [field("file", ["pdf"])], [], [], { price: { ...PRICE, unit: "page" } }),
  tool("make-speech", [field("file", ["docx", "md"], 0)], ["text"], [], { needs_one_of: ["file", "text"] }),
  tool("merge-pdf", [field("files", ["pdf"], 2, 50)]),
  tool("ocr-pdf", [field("file", ["pdf"])]),
  tool("read-pages", [field("file", ["pdf"])]),
  tool("remove-background", [field("file", PICTURES)]),
  tool("split-pdf", [field("file", ["pdf"])], ["every"]),
];

/** Tools that make one format, whatever they get. */
const OWN_FORMAT: Record<string, string> = { "make-speech": "mp3", "remove-background": "png" };

/** What a tool makes of its files: names and labels. `12-pages.pdf` has 12 pages. */
const makes = ({ tool, options, files }: Start): [name: string, label: string | null][] => {
  if (tool === "file-info") return [];
  const isSpeech = tool === "make-speech";
  const source = basename((files[0]?.[1] ?? (isSpeech ? "speech.txt" : "page.png")).split("?")[0] as string);
  const own = OWN_FORMAT[tool] ?? formatOf(extname(source).slice(1).toLowerCase());
  const format = String(options.to ?? own);
  const stem = String(options.file_name ?? basename(source, extname(source)));
  const pages = Number(/^(\d+)-pages/.exec(source)?.[1] ?? 1);
  const isByPage = tool === "read-pages" || PICTURES.includes(format);
  const count = tool === "split-pdf" ? pages / Number(options.every ?? 1) : isByPage ? pages : 1;
  const names = count === 1 ? [stem] : Array.from({ length: count }, (_, at) => `${stem}-${at + 1}`);
  const extra: [string, string][] = ["ocr-pdf", "read-pages"].includes(tool) ? [[`${stem}.txt`, "text"]] : [];
  return [...names.map((one): [string, null] => [`${one}.${format}`, null]), ...extra];
};

/** What a job costs: a credit for each minute, and `3-minutes.pdf` takes three. */
const costOf = ({ options, files }: Start): number => {
  const [first = ""] = files.map(([, name]) => name);
  const minutes = Number(/(\d+)-minutes/.exec(first)?.[1] ?? 1);
  return minutes + (isDear(extname(first).slice(1), options.to) ? 1 : 0);
};

/** A ZIP as simple as one can be: nothing in it is made smaller. */
const zipOf = (files: { name: string; content: Buffer }[]): Buffer => {
  const parts: Buffer[] = [];
  const list: Buffer[] = [];
  let at = 0;
  for (const { name: text, content } of files) {
    const name = Buffer.from(text);
    const about = Buffer.alloc(26);
    about.writeUInt32LE(20 + 0x08000000);
    about.writeUInt32LE(crc32(content), 10);
    about.writeUInt32LE(content.length, 14);
    about.writeUInt32LE(content.length, 18);
    about.writeUInt16LE(name.length, 22);
    const place = Buffer.alloc(14);
    place.writeUInt32LE(at, 10);
    const file = Buffer.concat([Buffer.from("PK\u0003\u0004"), about, name, content]);
    list.push(Buffer.from("PK\u0001\u0002\u0014\u0000"), about, place, name);
    parts.push(file);
    at += file.length;
  }
  const directory = Buffer.concat(list);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(files.length, 4);
  end.writeUInt16LE(files.length, 6);
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(at, 12);
  return Buffer.concat([...parts, directory, Buffer.from("PK\u0005\u0006"), end]);
};

/** A word in a file's name, and what its job ends with. */
const FAILS = [
  ["damaged", "file_damaged"],
  ["broke", "insufficient_credits"],
] as const;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const refusal = ({ status, code, headers }: Refusal, param: string | null = null, message = `about ${code}`) =>
  json({ error: { code, message, param, retryable: status === 429, request_id: "req_1" } }, status, headers);

/**
 * A small Novitora in memory. It keeps jobs and repeat keys as the real API does, and counts what is paid. A job never
 * gets ready when `slow` stands in the name of its file.
 */
export class Api {
  readonly starts: Start[] = [];
  readonly requests: { method: string; url: URL; headers: Headers }[] = [];
  readonly jobs = new Map<string, Job>();
  /** Starts that were at the API at the same time. */
  most = 0;
  /** Lets a test turn a start away, or do something when it comes. */
  onStart: (start: Start) => Refusal | undefined = () => undefined;
  onDownload: (count: number) => void = () => {};
  /** The API's names for results, when a test wants other ones. */
  nameOf = (name: string): string => name;
  /** What `GET /v1/account` says beside its id. */
  account: Record<string, unknown> = { test: false, credits: { available: 5, held: 0 }, caller: { caps: [] } };
  /** Turns any call away, or breaks it off when it throws. */
  onCall: (url: URL) => Refusal | undefined = () => undefined;
  /** How often a job has to be asked for until it has ended. */
  looks = 0;
  /** What `file-info` finds. */
  facts: Record<string, unknown> = { format: "pdf" };
  private readonly running = new Map<string, { end: Job; left: number }>();
  private busy = 0;
  private downloads = 0;
  private readonly keys = new Map<string, { request: string; id: string }>();
  private readonly results = new Map<string, { name: string; content: Buffer }>();

  /** What all jobs cost together. */
  get paid(): number {
    return [...this.jobs.values()].reduce((sum, job) => sum + job.credits, 0);
  }

  readonly fetch = async (address: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(address, init);
    const url = new URL(request.url);
    this.requests.push({ method: request.method, url, headers: request.headers });
    const no = this.onCall(url);
    if (no) return refusal(no);
    if (url.host === "files.test") return this.download(url.pathname.slice(1), request.signal);
    const [, , group, id, action] = url.pathname.split("/").map(decodeURIComponent);
    const query = Object.fromEntries(url.searchParams);
    if (group === "tools") {
      if (request.method === "POST") return this.start(id as string, request);
      return id ? this.describe(id, query) : json({ data: TOOLS, next_cursor: null });
    }
    if (group === "formats") return json({ data: formatsFor(query), next_cursor: null });
    if (group === "account") return json({ id: "acct_1", ...this.account });
    if (group === "jobs" && id === undefined) return this.list(query);
    const job = this.jobs.get(id ?? "");
    if (group !== "jobs" || !job) return refusal({ status: 404, code: "not_found" });
    const one = this.running.get(job.id);
    if (one && --one.left <= 0) {
      this.running.delete(job.id);
      Object.assign(job, one.end);
    }
    if (request.method === "DELETE") {
      this.jobs.delete(job.id);
      return json(null, 204);
    }
    if (action === "cancel") {
      const error = { code: "job_canceled", message: "It was canceled." };
      Object.assign(job, { status: "canceled", error, outputs: [], output_count: 0, download_url: null, credits: 0 });
    }
    const all = this.outputsOf(job);
    if (action === "content") {
      const main = all.filter(({ label }) => label === null);
      if (main.length === 0) return refusal({ status: 409, code: "job_has_no_files" });
      return this.download(main.length === 1 ? `${job.id}-0` : `${job.id}-zip`, request.signal);
    }
    if (action !== "outputs") return json(job);
    const from = Number(query.cursor ?? 0);
    return json({ data: all.slice(from, from + 100), next_cursor: from + 100 < all.length ? `${from + 100}` : null });
  };

  private download(id: string, signal: AbortSignal): Response {
    this.onDownload(++this.downloads);
    signal.throwIfAborted();
    const file = this.results.get(id);
    if (!file) return new Response("Gone.", { status: 404 });
    const name = `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`;
    return new Response(new Uint8Array(file.content), {
      headers: { "content-type": "application/pdf", "content-disposition": name },
    });
  }

  private describe(name: string, { to, from_format }: Record<string, string>): Response {
    const found = TOOLS.find((one) => one.name === name);
    if (!found) return refusal({ status: 404, code: "not_found" });
    if (name !== "convert" || to === undefined) return json(found);
    const target = formatOf(to);
    if (formatsFor({ to: target, ...(from_format ? { from_format } : {}) }).length === 0)
      return refusal({ status: 422, code: "unsupported_conversion" }, "to", `We cannot make "${to}" files.`);
    const { properties } = found.input_schema;
    const input_schema = { ...found.input_schema, properties: { ...properties, to: { enum: [target] } } };
    const price = isDear(from_format, target) ? { ...PRICE, credits: 2 } : PRICE;
    return json({ ...found, input_schema, price });
  }

  private list({ reference, status, tool: name }: Record<string, string>): Response {
    const fits = (job: Job) =>
      (reference === undefined || job.reference === reference) &&
      (status === undefined || job.status === status) &&
      (name === undefined || job.tool === name);
    // As in the real API, a list leaves out what the tools found.
    const data = [...this.jobs.values()].reverse().filter(fits);
    return json({ data: data.map((job) => ({ ...job, data: null })), next_cursor: null });
  }

  /** A day later: the files are gone and the repeat keys forgotten, but the records are still there. */
  forgetFiles(): void {
    this.keys.clear();
    this.results.clear();
    for (const job of this.jobs.values()) {
      const outputs = job.outputs.map((one) => ({ ...one, status: "deleted", url: null }));
      Object.assign(job, { outputs, data: null, download_url: null });
    }
  }

  private async start(name: string, request: Request): Promise<Response> {
    const isForm = request.headers.get("content-type")?.startsWith("multipart/form-data");
    const sent: [string, unknown][] = isForm
      ? [...(await request.formData())]
      : Object.entries((await request.json()) as object).flatMap(([key, value]) =>
          Array.isArray(value)
            ? value.map((one): [string, unknown] => [key, one])
            : [[key, value] as [string, unknown]],
        );
    const start: Start = { tool: name, key: request.headers.get("idempotency-key") ?? "", options: {}, files: [] };
    const contents: string[] = [];
    const fields = TOOLS.find((one) => one.name === name)?.file_fields.map((one) => one.name) ?? [];
    for (const [key, value] of sent) {
      if (!fields.includes(key)) start.options[key] = value;
      else if (value instanceof File) {
        start.files.push([key, value.name]);
        contents.push(await value.text());
      } else start.files.push([key, String(value)]);
    }
    this.most = Math.max(this.most, ++this.busy);
    await sleep(2);
    this.busy--;
    this.starts.push(start);
    const no = this.onStart(start);
    if (no) return refusal(no);
    const asked = JSON.stringify([start, contents]);
    const known = this.keys.get(start.key);
    // What failed is free, and so is its key.
    if (known && this.jobs.get(known.id)?.status !== "failed") {
      if (known.request !== asked) return refusal({ status: 422, code: "idempotency_key_reused" });
      const job = this.jobs.get(known.id);
      return job ? json(job, 201) : refusal({ status: 409, code: "already_deleted" });
    }
    const job = this.run(start);
    if (this.looks > 0) {
      this.running.set(job.id, { end: { ...job }, left: this.looks });
      const none = { outputs: [], output_count: 0, download_url: null, data: null, error: null, credits: 0 };
      Object.assign(job, { status: "running", ...none });
    }
    this.keys.set(start.key, { request: asked, id: job.id });
    // Whoever has gone does not hear of the job, but it is there.
    request.signal.throwIfAborted();
    return json(job, 201);
  }

  private run(start: Start): Job {
    const id = `job_${this.jobs.size + 1}`;
    const names = start.files.map(([, name]) => name);
    const cost = costOf(start);
    const isTooDear = cost > Number(start.options.max_credits ?? cost);
    const code = isTooDear
      ? "max_credits_reached"
      : FAILS.find(([word]) => names.some((name) => name.includes(word)))?.[1];
    const status = code ? "failed" : names.some((name) => name.includes("slow")) ? "running" : "succeeded";
    const job = {
      id,
      tool: start.tool,
      status,
      options: start.options,
      inputs: names.map((name) => ({ name: basename(name), size: 1000 })),
      input_count: names.length,
      outputs: [] as FileObject[],
      output_count: 0,
      download_url: null as string | null,
      data: start.tool === "file-info" ? this.facts : start.tool === "ocr-pdf" ? { page_count: 1 } : null,
      error: code ? { code, message: "The file is damaged." } : null,
      warnings: [] as unknown[],
      credits: status === "succeeded" ? cost : 0,
      reference: start.options.reference ?? null,
      created_at: new Date().toISOString(),
    } as unknown as Job;
    this.jobs.set(id, job);
    if (status !== "succeeded") return job;
    const all = makes(start).map(([name, label], at) => {
      const file = { name: this.nameOf(name), content: Buffer.from(`${id} ${name}`) };
      this.results.set(`${id}-${at}`, file);
      return {
        id: `file_${id}-${at}`,
        name: file.name,
        size: file.content.length,
        status: "ready",
        label,
        url: `https://files.test/${id}-${at}`,
      };
    }) as FileObject[];
    const main = all.filter((one) => one.label === null);
    const zip = `${String(start.options.file_name ?? basename(names[0] ?? "", extname(names[0] ?? "")))}.zip`;
    const inZip = main.map(({ id: file }) => this.results.get(file.replace("file_job", "job")));
    this.results.set(`${id}-zip`, { name: zip, content: zipOf(inZip as { name: string; content: Buffer }[]) });
    this.all.set(id, all);
    const download_url = main.length === 1 ? main[0]?.url : main.length > 1 ? `https://files.test/${id}-zip` : null;
    return Object.assign(job, { outputs: all.slice(0, 100), output_count: all.length, download_url });
  }

  private readonly all = new Map<string, FileObject[]>();
  private outputsOf = (job: Job): FileObject[] => this.all.get(job.id) ?? [];
}

const formatsFor = ({ to, from_format }: Record<string, string>) =>
  Object.entries(FORMATS)
    .filter(([name]) => from_format === undefined || name === formatOf(from_format))
    .filter(([, targets]) => to === undefined || targets.includes(formatOf(to)))
    .map(([name, converts_to]) => ({ name, converts_to }));
