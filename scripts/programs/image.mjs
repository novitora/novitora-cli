#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
// The command line in a container: ghcr.io/novitora/novitora. It is the archive for Linux of a release, as it is, on top of a
// small base with the C library and the certificates and without a shell. Nothing is built, so the same archives give the same
// checksum everywhere, and our release signs it before anything is pushed. A trial never gets one.
//
//   docker run --rm -e NOVITORA_API_KEY -v "$PWD:/work" ghcr.io/novitora/novitora convert report.docx --to pdf
//
//   node scripts/programs/image.mjs sum <version> <folder with the archives>     prints the checksum; needs no network
//   node scripts/programs/image.mjs push <version> <folder with the archives>    pushes it, with GITHUB_TOKEN (IMAGE names
//                                                                                another place)
//   node scripts/programs/image.mjs update                                       writes image-base.json for the newest base
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

const BASE = "https://gcr.io/distroless/cc-debian13";
const IMAGE = "https://ghcr.io/novitora/novitora";
const LIST = join(import.meta.dirname, "image-base.json");
const PROCESSORS = { amd64: "novitora-linux-x64.tar.gz", arm64: "novitora-linux-arm64.tar.gz" };
const OCI = "application/vnd.oci.image";

const sumOf = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** Everything that the image adds to its base: its checksum, the lists that lead to it, and the archives. */
const make = (version, folder) => {
  const base = JSON.parse(readFileSync(LIST, "utf8"));
  const blobs = [];
  const add = (mediaType, bytes) => {
    const blob = { mediaType, digest: sumOf(bytes), size: bytes.length };
    blobs.push({ ...blob, bytes });
    return blob;
  };
  const addList = (mediaType, value) => add(mediaType, Buffer.from(JSON.stringify(value)));
  const about = {
    "org.opencontainers.image.source": "https://github.com/novitora/novitora-cli",
    "org.opencontainers.image.version": version,
    "org.opencontainers.image.licenses": "MIT",
    "org.opencontainers.image.description": "The command line of the Novitora API",
  };
  const manifests = Object.entries(PROCESSORS).map(([architecture, file]) => {
    const archive = readFileSync(join(folder, file));
    const { layers, config } = base.processors[architecture];
    // The release writes the time of its commit into the archive.
    const created = new Date(archive.readUInt32LE(4) * 1000).toISOString();
    const all = {
      architecture,
      os: "linux",
      ...(config.variant && { variant: config.variant }),
      created,
      config: {
        // doctor names the line that brings a newer one. Settings go to a folder that every user may write to.
        Env: [
          ...config.config.Env.filter((one) => !one.startsWith("HOME=")),
          "HOME=/tmp",
          "NOVITORA_IMAGE=ghcr.io/novitora/novitora",
        ],
        Entrypoint: ["/novitora"],
        WorkingDir: "/work",
        Labels: about,
      },
      rootfs: { type: "layers", diff_ids: [...config.rootfs.diff_ids, sumOf(gunzipSync(archive))] },
    };
    return {
      ...addList(`${OCI}.manifest.v1+json`, {
        schemaVersion: 2,
        mediaType: `${OCI}.manifest.v1+json`,
        config: addList(`${OCI}.config.v1+json`, all),
        layers: [...layers, add(`${OCI}.layer.v1.tar+gzip`, archive)],
      }),
      platform: { architecture, os: "linux", ...(config.variant && { variant: config.variant }) },
    };
  });
  const index = addList(`${OCI}.index.v1+json`, {
    schemaVersion: 2,
    mediaType: `${OCI}.index.v1+json`,
    manifests,
    annotations: about,
  });
  return { sum: index.digest, blobs, layers: Object.values(base.processors).flatMap((one) => one.layers) };
};

/** An address split as registries want it: https://ghcr.io/novitora/novitora -> https://ghcr.io/v2/novitora/novitora. */
const at = (image) => `${new URL(image).origin}/v2${new URL(image).pathname}`;

const ask = async (url, { ok = [200], ...options } = {}) => {
  const answer = await fetch(url, options);
  if (!ok.includes(answer.status)) {
    const said = (await answer.text()).slice(0, 300);
    throw new Error(
      `${options.method ?? "GET"} ${new URL(url).origin}${new URL(url).pathname} answered ${answer.status}: ${said}`,
    );
  }
  return answer;
};

/** What stands at the base under this name. Whatever has a checksum in its name must have it. */
const read = async (kind, name) => {
  const accept = `${OCI}.index.v1+json, ${OCI}.manifest.v1+json`;
  const answer = await ask(`${at(BASE)}/${kind}/${name}`, kind === "manifests" ? { headers: { accept } } : {});
  const bytes = Buffer.from(await answer.arrayBuffer());
  if (name.startsWith("sha256:") && sumOf(bytes) !== name) throw new Error(`${name} of the base has another checksum`);
  return bytes;
};

const update = async () => {
  const index = await read("manifests", "latest");
  const processors = {};
  for (const architecture of Object.keys(PROCESSORS)) {
    const { digest } = JSON.parse(index).manifests.find(({ platform }) => platform.architecture === architecture);
    const { config, layers } = JSON.parse(await read("manifests", digest));
    const { variant, rootfs, config: settings } = JSON.parse(await read("blobs", config.digest));
    const plain = layers.map(({ mediaType, digest, size }) => ({ mediaType, digest, size }));
    processors[architecture] = { layers: plain, config: { variant, rootfs, config: { Env: settings.Env } } };
  }
  writeFileSync(LIST, `${JSON.stringify({ image: BASE, sum: sumOf(index), processors }, null, 2)}\n`);
};

const push = async (version, folder) => {
  const image = process.env.IMAGE ?? IMAGE;
  const { sum, blobs, layers } = make(version, folder);
  const headers = {};
  if (process.env.GITHUB_TOKEN) {
    const login = Buffer.from(`${process.env.GITHUB_ACTOR ?? "novitora"}:${process.env.GITHUB_TOKEN}`).toString(
      "base64",
    );
    const { host, origin, pathname } = new URL(image);
    const question = `${origin}/token?service=${host}&scope=repository:${pathname.slice(1)}:pull,push`;
    const { token } = await (await ask(question, { headers: { authorization: `Basic ${login}` } })).json();
    headers.authorization = `Bearer ${token}`;
  }
  const give = async (digest, bytes) => {
    const there = await ask(`${at(image)}/blobs/${digest}`, { method: "HEAD", headers, ok: [200, 404] });
    if (there.status === 200) return;
    const body = await bytes();
    const start = await ask(`${at(image)}/blobs/uploads/`, { method: "POST", headers, ok: [202] });
    const place = new URL(start.headers.get("location"), image);
    place.searchParams.set("digest", digest);
    await ask(place, {
      method: "PUT",
      headers: { ...headers, "content-type": "application/octet-stream" },
      body,
      ok: [201],
    });
  };
  const isList = ({ mediaType }) => /\.(manifest|index)\.v1\+json$/.test(mediaType);
  for (const { digest } of new Map(layers.map((one) => [one.digest, one])).values())
    await give(digest, () => read("blobs", digest));
  for (const { digest, bytes } of blobs.filter((one) => !isList(one))) await give(digest, () => bytes);
  for (const { mediaType, digest, bytes } of blobs.filter(isList)) {
    for (const name of digest === sum ? [version, "latest"] : [digest]) {
      await ask(`${at(image)}/manifests/${name}`, {
        method: "PUT",
        headers: { ...headers, "content-type": mediaType },
        body: bytes,
        ok: [201],
      });
    }
  }
  return sum;
};

const [what, version, folder] = process.argv.slice(2);
if (what === "update") {
  await update();
} else if ((what === "sum" || what === "push") && /^\d+\.\d+\.\d+$/.test(version) && folder) {
  console.log(what === "sum" ? make(version, folder).sum : await push(version, folder));
} else {
  console.error("usage: node scripts/programs/image.mjs sum | push <version> <folder with the archives>, or update");
  process.exit(2);
}
