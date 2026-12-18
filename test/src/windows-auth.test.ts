// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it, jest } from "@jest/globals";
import { parse } from "url";
import { Readable } from "stream";
import type { IHttpClient, IHttpClientResponse, IRequestInfo } from "azure-devops-node-api/interfaces/common/VsoBaseInterfaces.js";
import { createWindowsAuth, validateWindowsServer, windowsTransport } from "../../src/windows-auth";

const server = new URL("https://ado.example.org:8443/tfs");
const target = server.href + "/DefaultCollection/_apis/projects";

function setup() {
  const ticket = jest.fn<() => Promise<string>>().mockResolvedValue("ticket");
  const fetch = jest.fn<typeof globalThis.fetch>().mockResolvedValue(new Response());
  const auth = windowsTransport(server, ticket, fetch);
  return { ...auth, ticket, request: fetch };
}

describe("Windows integrated authentication", () => {
  it.each([undefined, "invalid", "http://ado.example.org", "https://user@ado.example.org", "https://ado.example.org?q=1", "https://ado.example.org/#fragment"])(
    "rejects an unsafe or missing server before loading SSPI (%s)",
    async (url) => {
      await expect(createWindowsAuth(url)).rejects.toThrow("SERVER_URL");
    }
  );

  it("preserves the server path and non-default port", () => {
    expect(validateWindowsServer(server.href)).toEqual(server);
  });

  it("passes unrelated fetch calls through unchanged", async () => {
    const { fetch, request, ticket } = setup();
    const init = { headers: { authorization: "Bearer other" } };
    await fetch(target, init);
    expect(request).toHaveBeenCalledWith(target, init);
    expect(ticket).not.toHaveBeenCalled();
  });

  it("uses a fresh ticket for each fetch, preserving request metadata and preventing redirects", async () => {
    const { fetch, request, ticket, tokenProvider } = setup();
    const headers = { "Authorization": "Bearer " + (await tokenProvider()), "X-Test": "kept" };
    const input = new Request(target, { headers });
    await fetch(input);
    await fetch(target, { method: "POST", headers, body: "{}", redirect: "follow" });
    expect(ticket).toHaveBeenCalledTimes(2);
    for (const [, init] of request.mock.calls) {
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Negotiate ticket");
      expect(new Headers(init?.headers).get("X-Test")).toBe("kept");
    }
    expect(request.mock.calls[1][1]).toMatchObject({ method: "POST", body: "{}" });
    expect(input.headers.get("Authorization")).toBe(headers.Authorization);
  });

  it.each(["https://other.example.org:8443/", "https://ado.example.org/", "http://ado.example.org:8443/", "https://user@ado.example.org:8443/"])(
    "rejects %s before generating a ticket on either transport",
    async (url) => {
      const { handler, fetch, tokenProvider, request, ticket } = setup();
      await expect(fetch(url, { headers: { authorization: "Bearer " + (await tokenProvider()) } })).rejects.toThrow("origin");
      const info = { parsedUrl: parse(url), options: {} } as IRequestInfo;
      await expect(handler.handleAuthentication({} as IHttpClient, info, null)).rejects.toThrow("origin");
      expect(ticket).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    }
  );

  it("only accepts an SDK Negotiate challenge on the configured host and port", () => {
    const { handler } = setup();
    handler.prepareRequest({ host: server.hostname, port: 8443 });
    expect(() => handler.prepareRequest({ host: server.hostname, port: 443 })).toThrow("host and port");
    expect(() => handler.prepareRequest({ host: "other.example.org", port: 8443 })).toThrow("host and port");
    const resume = jest.fn();
    const response = (statusCode: number, header: string) => ({ message: { statusCode, headers: { "www-authenticate": header }, resume } }) as unknown as IHttpClientResponse;
    expect(handler.canHandleAuthentication(response(401, "Basic, NTLM"))).toBe(false);
    expect(handler.canHandleAuthentication(response(403, "Negotiate"))).toBe(false);
    expect(handler.canHandleAuthentication(response(401, "Bearer, Basic, negotiate, NTLM"))).toBe(true);
    expect(resume).toHaveBeenCalledTimes(1);
  });

  it("retries the SDK request once with its original body and refuses to replay streams", async () => {
    const { handler, ticket } = setup();
    const requestRaw = jest.fn();
    const client = { requestRaw } as unknown as IHttpClient;
    const info: IRequestInfo = { parsedUrl: parse(target), options: { headers: { accept: "application/json" } }, httpModule: null };
    await handler.handleAuthentication(client, info, "body");
    expect(requestRaw).toHaveBeenCalledWith(info, "body");
    expect(info.options.headers).toEqual({ accept: "application/json", authorization: "Negotiate ticket" });
    await expect(handler.handleAuthentication(client, info, Readable.from("body"))).rejects.toThrow("streamed");
    expect(ticket).toHaveBeenCalledTimes(1);
    expect(requestRaw).toHaveBeenCalledTimes(1);
  });

  it("does not send requests or fall back to another identity on an SSPI failure", async () => {
    const { fetch, tokenProvider, request, ticket } = setup();
    ticket.mockRejectedValueOnce(new Error("SSPI unavailable"));
    await expect(fetch(target, { headers: { authorization: "Bearer " + (await tokenProvider()) } })).rejects.toThrow("SSPI unavailable");
    expect(request).not.toHaveBeenCalled();
  });
});
