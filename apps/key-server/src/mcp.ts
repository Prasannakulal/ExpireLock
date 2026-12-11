import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { RequestHandler } from "express";
import { z } from "zod";
import type { Documents, Reply } from "./documents.js";

async function toolResult(operation: Promise<Reply>): Promise<CallToolResult> {
  try {
    const { body, status } = await operation;
    if (status === 200) return { content: [{ type: "text", text: JSON.stringify(body) }] };
    const message = "error" in body && typeof body.error === "string" ? body.error : "Request failed.";
    return { isError: true, content: [{ type: "text", text: message }] };
  } catch {
    return { isError: true, content: [{ type: "text", text: "The key server could not complete this request." }] };
  }
}

export function mcpHandler(docs: Documents): RequestHandler {
  return async (req, res) => {
    if (Array.isArray(req.body)) {
      res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one request at a time." } });
      return;
    }
    const owner: string = res.locals.owner;
    const server = new McpServer({ name: "expirelock", version: "0.1.0" });
    const docId = z.string().regex(/^el_[A-Za-z0-9_-]{1,100}$/);
    server.registerTool("document_status", {
      description: "Get the name, access status and seconds until expiry for one named document.",
      inputSchema: { docId }, annotations: { readOnlyHint: true }
    }, ({ docId }) => toolResult(docs.action(owner, docId, "status")));
    server.registerTool("read_document", {
      description: "Read masked text using the current password. Supply up to five pages, e.g. 1-5. Use the returned next fields to continue.",
      inputSchema: { docId, password: z.string().max(128), pages: z.string().max(19).optional(),
        offset: z.number().int().nonnegative().optional() }
    }, ({ docId, password, pages, offset }) => toolResult(docs.action(owner, docId, "read", { password }, { pages, offset })));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.once("close", () => { void server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}
