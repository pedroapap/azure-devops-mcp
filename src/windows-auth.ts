// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { randomUUID } from "crypto";
import type { IRequestHandler } from "azure-devops-node-api/interfaces/common/VsoBaseInterfaces.js";

export interface WindowsAuth {
  handler: IRequestHandler;
  tokenProvider: () => Promise<string>;
  fetch: typeof fetch;
}

// Optional native peer. Keep non-Windows installs and all other auth modes independent of SSPI.
const kerberosPackage = "kerberos";

export async function createWindowsAuth(serverUrl: string | undefined): Promise<WindowsAuth> {
  const server = validateWindowsServer(serverUrl);
  if (process.platform !== "win32") {
    throw new Error("Windows authentication requires a Windows host.");
  }

  const { default: kerberos } = await import(kerberosPackage).catch(() => {
    throw new Error("Windows authentication requires the optional kerberos package. Install kerberos@7 alongside @azure-devops/mcp.");
  });

  return windowsTransport(server, async () => {
    // Each request needs its own context. Kerberos authenticators cannot be replayed.
    const client = await kerberos.initializeClient(`HTTP/${server.hostname}`, { mechOID: kerberos.GSS_MECH_OID_KRB5 });
    return client.step("");
  });
}

export function validateWindowsServer(value: string | undefined): URL {
  if (!value || !URL.canParse(value)) {
    throw new Error("Windows authentication requires SERVER_URL.");
  }
  const server = new URL(value);
  if (server.protocol !== "https:" || server.username || server.password || server.search || server.hash) {
    throw new Error("SERVER_URL must be an HTTPS URL without credentials, query or fragment.");
  }
  return server;
}

export function windowsTransport(server: URL, getTicket: () => Promise<string>, originalFetch = globalThis.fetch): WindowsAuth {
  // Existing REST tools pass the token provider result as a Bearer value. Only
  // intercept our own marker. No Kerberos ticket is ever returned to a tool.
  const marker = randomUUID();
  async function authorization(url: URL): Promise<string> {
    if (url.origin !== server.origin || url.username || url.password) {
      throw new Error("Windows authentication refused a request outside the configured server origin.");
    }
    const ticket = await getTicket();
    if (!ticket) throw new Error("Windows authentication returned no Kerberos ticket.");
    return `Negotiate ${ticket}`;
  }

  return {
    tokenProvider: async () => marker,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (headers.get("authorization") !== `Bearer ${marker}`) return originalFetch(input, init);

      const url = new URL(input instanceof Request ? input.url : input.toString());
      headers.set("authorization", await authorization(url));
      return originalFetch(input, { ...init, headers, redirect: "error" });
    },
    handler: {
      prepareRequest(options) {
        if (options.host !== server.hostname || Number(options.port) !== Number(server.port || 443)) {
          throw new Error("Windows authentication requires the configured server host and port.");
        }
      },
      canHandleAuthentication(response) {
        const challenge = response.message.headers["www-authenticate"] ?? "";
        if (response.message.statusCode !== 401 || !/(?:^|,)\s*Negotiate\s*(?:,|$)/i.test(challenge)) return false;
        response.message.resume();
        return true;
      },
      async handleAuthentication(client, info, body) {
        // typed-rest-client invokes this only on a 401. Retry once without following redirects.
        if (body != null && typeof body !== "string" && !Buffer.isBuffer(body)) {
          throw new Error("Windows authentication cannot retry a streamed request body.");
        }
        const value = await authorization(new URL(info.parsedUrl.href));
        info.options.headers = { ...info.options.headers, authorization: value };
        return client.requestRaw(info, body);
      },
    },
  };
}
