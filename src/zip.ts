// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { open } from "node:fs/promises";

/** How big the files in a ZIP are, read from the list at its end. Empty when there is no such list. */
export const sizesInZip = async (path: string): Promise<number[]> => {
  const file = await open(path);
  try {
    const { size } = await file.stat();
    const read = async (start: number, length: number) =>
      (await file.read(Buffer.alloc(length), 0, length, start)).buffer;
    // The last 22 bytes say where the list is. Only a comment of up to 65,535 bytes can stand behind them.
    const tail = await read(Math.max(0, size - 65_557), Math.min(size, 65_557));
    const end = tail.lastIndexOf("PK\u0005\u0006", undefined, "latin1");
    if (end < 0) return [];
    const [length, start] = [tail.readUInt32LE(end + 12), tail.readUInt32LE(end + 16)];
    if (start + length > size) return [];
    const list = await read(start, length);
    const sizes: number[] = [];
    for (let at = 0; at + 46 <= length; ) {
      sizes.push(list.readUInt32LE(at + 24));
      // Behind each entry stand its name, more facts and a comment, as long as it says here.
      at += 46 + list.readUInt16LE(at + 28) + list.readUInt16LE(at + 30) + list.readUInt16LE(at + 32);
    }
    return sizes;
  } finally {
    await file.close();
  }
};
