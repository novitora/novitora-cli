// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { NovitoraError } from "@novitora/sdk/node";

/** Something is wrong with the sign-in itself, so every call would hear the same. `code` says what a program can do. */
export class SignInError extends NovitoraError {
  constructor(
    message: string,
    override readonly code: "sign_in_ended" | "sign_in_failed" | "sign_in_unreachable" | "keychain_unavailable",
  ) {
    super(message);
  }
}
