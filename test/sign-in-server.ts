// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
// MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** One sign-in: a used refresh token ends all of it, as strict servers do. */
interface SignIn {
  refresh: string;
  used: Set<string>;
  access: Set<string>;
  ended: boolean;
}

/** The sign-in server and the file of the API that names it, on this machine. */
export class SignInServer {
  readonly signIns: SignIn[] = [];
  /** What came to the token address: `authorization_code` or `refresh_token`. */
  readonly asked: string[] = [];
  /** Seconds an access token lives. */
  life = 86_400;
  /** While true, nothing is answered but errors. */
  away = false;
  address = "";
  /** The API it signs people in for. */
  resource = "https://api.test";
  private readonly codes = new Map<string, { challenge: string; back: string }>();
  private readonly server: Server = createServer((request, response) => {
    this.answer(request).then(
      ([status, body]) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      },
      () => response.destroy(),
    );
  });

  async start(): Promise<void> {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.address = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop(): Promise<void> {
    this.server.closeAllConnections();
    this.server.close();
  }

  /** What the person's browser gets for a yes: where it goes next. */
  yes(page: string): string {
    const asked = new URL(page).searchParams;
    if (asked.get("resource") !== this.resource || asked.get("scope") !== "read run") throw new Error("odd");
    const code = randomUUID();
    this.codes.set(code, { challenge: asked.get("code_challenge") ?? "", back: asked.get("redirect_uri") ?? "" });
    return this.back(page, { code });
  }
  back(page: string, answer: Record<string, string>): string {
    const asked = new URL(page).searchParams;
    const to = new URL(asked.get("redirect_uri") ?? "");
    const all = { state: asked.get("state") ?? "", iss: this.address, ...answer };
    for (const [name, value] of Object.entries(all)) to.searchParams.set(name, value);
    return to.href;
  }
  knows(token: string): boolean {
    return this.signIns.some(({ access, ended }) => !ended && access.has(token));
  }
  /** Every token there ever was. */
  get secrets(): string[] {
    return this.signIns.flatMap(({ refresh, used, access }) => [refresh, ...used, ...access]);
  }

  private give(signIn: SignIn): [number, object] {
    const access_token = `access-${randomUUID()}`;
    signIn.access.add(access_token);
    return [200, { access_token, refresh_token: signIn.refresh, expires_in: this.life, token_type: "bearer" }];
  }

  private async answer(request: IncomingMessage): Promise<[number, object]> {
    if (this.away) return [503, {}];
    const path = request.url ?? "";
    if (path === "/.well-known/oauth-protected-resource")
      return [200, { resource: this.resource, authorization_servers: [this.address] }];
    if (path === "/.well-known/oauth-authorization-server")
      return [
        200,
        {
          issuer: this.address,
          authorization_endpoint: `${this.address}/authorize`,
          token_endpoint: `${this.address}/token`,
          revocation_endpoint: `${this.address}/revoke`,
          authorization_response_iss_parameter_supported: true,
        },
      ];
    let text = "";
    for await (const chunk of request) text += chunk;
    const form = Object.fromEntries(new URLSearchParams(text)) as Record<string, string>;
    if (path === "/revoke") {
      const found = this.signIns.find(({ refresh }) => refresh === form.token);
      if (found) found.ended = true;
      return [200, {}];
    }
    this.asked.push(form.grant_type ?? "");
    if (form.grant_type === "authorization_code") {
      const known = this.codes.get(form.code ?? "");
      this.codes.delete(form.code ?? "");
      const challenge = createHash("sha256")
        .update(form.code_verifier ?? "")
        .digest("base64url");
      if (known?.challenge !== challenge || known.back !== form.redirect_uri) return [400, { error: "invalid_grant" }];
      const signIn = {
        refresh: `refresh-${randomUUID()}`,
        used: new Set<string>(),
        access: new Set<string>(),
        ended: false,
      };
      this.signIns.push(signIn);
      return this.give(signIn);
    }
    const token = form.refresh_token ?? "";
    const found = this.signIns.find(({ refresh, used }) => refresh === token || used.has(token));
    if (!found || found.ended || found.used.has(token)) {
      if (found) found.ended = true;
      return [400, { error: "invalid_grant" }];
    }
    found.used.add(token);
    found.refresh = `refresh-${randomUUID()}`;
    return this.give(found);
  }
}
