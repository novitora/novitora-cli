// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { type LookupAddress, lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { quotable, UsageError } from "../inputs.js";

// An event holds links that open without a key. So it goes to this computer and its own network, and nowhere else.

const NETWORK = new BlockList();
NETWORK.addSubnet("127.0.0.0", 8);
NETWORK.addSubnet("10.0.0.0", 8);
NETWORK.addSubnet("172.16.0.0", 12);
NETWORK.addSubnet("192.168.0.0", 16);
NETWORK.addAddress("::1", "ipv6");
NETWORK.addSubnet("fc00::", 7, "ipv6");

/** Whether an address belongs to this computer or to a private network. */
export const isNear = (ip: string): boolean =>
  NETWORK.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4") ||
  Object.values(networkInterfaces()).some((all) => all?.some(({ address }) => address === ip));

export class FarError extends Error {}

/** Finds a name as usual, and gives only what is near. Asked anew for each call: a name can lead elsewhere later. */
export const lookupNear: LookupFunction = (name, options, done) => {
  // Browsers take every name below `localhost` for this computer. Not every system does.
  const host = name.toLowerCase().endsWith(".localhost") ? "localhost" : name;
  lookup(host, { ...options, all: true }, (error, found) => {
    const near = (found as LookupAddress[] | undefined)?.filter(({ address }) => isNear(address)) ?? [];
    const [first] = near;
    if (error || !first) return done(error ?? new FarError(`${name} is not in this network.`), "", 0);
    if (options.all) done(null, near);
    else done(null, first.address, first.family);
  });
};
const findNear = promisify<string, { all: true }, unknown>(lookupNear as never);

/** The address of a program nearby, from what somebody typed. Refused before anything is asked or sent. */
export const nearAddress = async (text: string): Promise<URL> => {
  const typed = text.trim();
  const address = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`;
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (!url || !["http:", "https:"].includes(url.protocol))
    throw new UsageError(`"${quotable(text)}" is not an address such as localhost:3000/novitora.`);
  if (url.username || url.password) throw new UsageError("The address of your program cannot have a password in it.");
  // Servers say this when they listen everywhere. It is no address that one can call.
  if (["0.0.0.0", "[::]"].includes(url.hostname)) url.hostname = "localhost";
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const far = new UsageError(
    `${host} is not on this computer or in its network. An event holds links that open without a key, so it goes nowhere else. For a server on the internet, make a webhook: https://novitora.com/docs/api/webhooks`,
  );
  if (isIP(host)) {
    if (!isNear(host)) throw far;
    return url;
  }
  await findNear(host, { all: true }).catch((error: unknown) => {
    throw error instanceof FarError ? far : new UsageError(`There is no computer called ${host} here.`);
  });
  return url;
};
