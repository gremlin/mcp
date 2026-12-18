import { isInputRequiredResult, McpServer } from "@modelcontextprotocol/server";
import z from "zod";
import { GremlinApi, GremlinApiError } from "../client/gremlin";
import { log } from "../log";
import { createGetCurrentTestSuiteTool, createGetPendingTestRunsTool, createGetRecentReliabilityTestsTool, createGetReliabilityExperimentTool, createGetReliabilityReportTool, createRunReliabilityTestTool } from "./reliability-management";
import { createGetServiceDependenciesTool, createGetServiceStatusChecksTool, createListServiceRisksTool, createListServicesTool } from "./services";
import { createGetTeamTool, createListTeamsTool } from "./teams";
import { createGetPricingReportTool, createGetClientSummaryTool, createGetAttackSummaryTool } from "./company";
import {
  createCreateGremlinApiTool,
  createDeleteGremlinApiTool,
  createReadGremlinApiTool,
  createSearchGremlinApiTool,
  createUpdateGremlinApiTool,
} from "./openapi";
import { createGetContainerTool, createMatchContainersTool, createListContainerLabelKeysTool } from "./containers";

interface Tool {
  name: string;
  /**
   * Human-readable display name, shown to users wherever the tool is listed.
   *
   * <p>Required: the directory review rejects a tool without one, and the submission portal flags
   * it before a listing can be sent. Kept non-optional here so a new tool cannot be added without
   * one -- that is a compile error rather than a rejection weeks later.
   */
  title: string;
  description: string;
  schema: z.ZodRawShape;
  annotations?: Record<string, any>;
  handler: (args: any, extra: any) => Promise<any>;
}

/** Every tool name this process has registered; the set is the same for every server. */
const registeredToolNames = new Set<string>();

export function isRegisteredTool(name: string): boolean {
  return registeredToolNames.has(name);
}

export function registerTools(server: McpServer, api: GremlinApi) {
  const tools: Tool[] = [
    createListServicesTool(api),
    createGetServiceDependenciesTool(api),
    createGetServiceStatusChecksTool(api),
    createListServiceRisksTool(api),

    createGetReliabilityReportTool(api),
    createGetReliabilityExperimentTool(api),
    createGetRecentReliabilityTestsTool(api),
    createGetCurrentTestSuiteTool(api),
    createRunReliabilityTestTool(api),
    createGetPendingTestRunsTool(api),

    createListTeamsTool(api),
    createGetTeamTool(api),

    createGetPricingReportTool(api),
    createGetClientSummaryTool(api),
    createGetAttackSummaryTool(api),

    createGetContainerTool(api),
    createMatchContainersTool(api),
    createListContainerLabelKeysTool(api),

    createSearchGremlinApiTool(api),
    // Split by HTTP safety class rather than one tool taking a method parameter: a single tool
    // spanning GET and DELETE cannot carry an honest readOnly/destructive annotation, and those
    // annotations are what decide whether Claude confirms a call.
    createReadGremlinApiTool(api),
    createCreateGremlinApiTool(api),
    createUpdateGremlinApiTool(api),
    createDeleteGremlinApiTool(api),
  ];

  for (const tool of tools) {
    registeredToolNames.add(tool.name);
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        // MCP SDK v2 wraps a raw shape with its own bundled zod; a schema object from ours is used as is.
        inputSchema: z.object(tool.schema),
        // The spec defines title in both places; clients differ in which one they display.
        annotations: { ...tool.annotations, title: tool.title } as any,
      },
      async (args: Record<string, any>, extra: any) => {
        try {
          const result = await tool.handler(args, extra);

          // On protocol revision 2026-07-28 a tool asks the user a question by returning it.
          if (isInputRequiredResult(result) || (result && typeof result === 'object' && 'content' in result)) {
            return result as any;
          }

          return {
            content: [
              {
                type: "text",
                text: typeof result === 'string' ? result : JSON.stringify(result, null, 2),
              },
            ],
          } as any;
        } catch (error) {
          // The model sees the message; this is the only place the server sees it. Bad arguments
          // are the caller's problem, anything else is ours.
          const inputError = error instanceof GremlinApiError && error.isInputError;
          (inputError ? log.warn : log.error)('tool call failed', { tool: tool.name, error });

          // structuredContent is a best-effort signal for clients that read it —
          // the text block above (readable by any MCP client) remains the
          // channel that actually carries the retry guidance to the model.
          // Output-schema validation is skipped entirely for isError results
          // (see the MCP SDK's validateToolOutput), so this needs no outputSchema.
          const structuredContent = error instanceof GremlinApiError
            ? { isInputError: error.isInputError, ...(error.statusCode !== undefined && { statusCode: error.statusCode }) }
            : undefined;

          return {
            content: [
              {
                type: "text",
                text: error instanceof Error ? error.message : String(error),
              },
            ],
            isError: true,
            ...(structuredContent && { structuredContent }),
          } as any;
        }
      }
    );
  }
}
