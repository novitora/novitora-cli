// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
/**
 * False when requests should not say how the calls before them ended. Every client here gets it. The README names the
 * variable; whoever writes one of the other words means the same.
 */
export const wantsTelemetry = (env: Record<string, string | undefined>): boolean =>
  !/^(0|false|off|no)$/i.test(env.NOVITORA_TELEMETRY?.trim() ?? "");
