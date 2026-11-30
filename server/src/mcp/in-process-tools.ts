import { BadRequestException, ForbiddenException, Injectable, NotFoundException, type OnModuleInit } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import type { McpContext } from "@nestjs/mcp";
import type { QuestionStep } from "@decent-sync/protocol";
import { type DeclaredTool, declaredTools } from "./tools.js";
import type { McpCaller, ToolCaller } from "./token-verifier.js";

// The tools, called in process (ADR-0039): what the built-in assistant reads
// through while it answers a Question, with no request to the MCP endpoint,
// so it works with that endpoint switched off (MCP_ENABLED) and on a server
// nothing outside reaches. Each call runs the method an assistant app's call
// runs, behind the same budget guard (`BudgetedTool`), as the caller it is
// given, which the tool reads its Scope from as it does a Connected App's
// (`callerOf`). What the MCP module does around a call is done here instead:
// the tool's scopes are checked against the caller's, and its input against
// its schema, which also fills in the schema's defaults.

/** A tool as a model provider is told of it: its name, description and input as JSON Schema, as an assistant app is told them. */
export interface OfferedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** What a step says is being read while it is called. */
  reads: QuestionStep;
}

/** A Standard Schema that can give its JSON Schema, as every tool's input is (Zod 4.2 or later). */
interface InputSchema {
  "~standard": {
    validate(value: unknown): unknown;
    jsonSchema: { input(options: { target: string }): Record<string, unknown> };
  };
}

/** What a tool with no input takes: an object, which the provider's API requires of every tool. */
const NO_INPUT = { type: "object", properties: {}, additionalProperties: false } as const;

@Injectable()
export class InProcessTools implements OnModuleInit {
  private readonly tools = new Map<string, DeclaredTool & { instance: Record<string, (input: unknown, context: McpContext) => unknown> }>();

  constructor(private readonly moduleRef: ModuleRef) {}

  onModuleInit(): void {
    for (const tool of declaredTools()) this.tools.set(tool.name, { ...tool, instance: this.moduleRef.get(tool.provider) });
  }

  /**
   * The tools a caller that only reads is offered, in the order declared,
   * which never changes between requests: those marked as only reading,
   * whose scopes the caller holds, that say what a step reads, and, for a
   * caller with a Viewer's Scope, that a Viewer may call, but any held out
   * of what the built-in assistant reads, as the tool that reads Questions
   * is. Derived from the declarations alone.
   */
  offered(caller: ToolCaller): OfferedTool[] {
    return [...this.tools.values()].flatMap((tool) => {
      const { reads } = tool.extras;
      if (!this.mayCall(tool, caller) || reads === undefined) return [];
      const schema = tool.options.inputSchema as InputSchema | undefined;
      // The meta-schema's address says nothing a provider needs.
      const { $schema: _, ...inputSchema }: Record<string, unknown> = schema ? schema["~standard"].jsonSchema.input({ target: "draft-2020-12" }) : NO_INPUT;
      return [{ name: tool.name, description: tool.options.description ?? "", inputSchema, reads }];
    });
  }

  /**
   * Calls a tool as `caller`, with `input` as its schema reads it, and gives
   * what it returns, within its budget. Refused, and never run, where the
   * caller may not call it: a tool that changes something, one its scopes
   * don't cover, one a Viewer may not read, or one held out of what the
   * built-in assistant reads, for any caller here, as only the built-in
   * assistant is served in process. An input the schema refuses is
   * a bad request saying what is wrong with it.
   */
  async call(name: string, input: unknown, caller: ToolCaller, signal: AbortSignal): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) throw new NotFoundException(`No tool is named ${JSON.stringify(name.slice(0, 80))}`);
    if (!this.mayCall(tool, caller)) throw new ForbiddenException(`${tool.name} is not a tool this caller may call: it only reads, and reads what a Viewer may, but for Questions`);
    const schema = tool.options.inputSchema as InputSchema | undefined;
    const value = schema ? await validated(schema, input) : undefined;
    return tool.instance[tool.method]!(value, contextOf(tool.name, caller, signal));
  }

  private mayCall(tool: DeclaredTool, caller: ToolCaller): boolean {
    if (!tool.readOnly || !tool.extras.builtInAssistant) return false;
    if (!(tool.options.scopes ?? []).every((scope) => caller.scopes.includes(scope))) return false;
    return tool.extras.viewers || caller.scope.kind !== "nothing";
  }
}

/** An input as its tool's schema reads it, its defaults filled in; a bad request naming each problem otherwise. */
async function validated(schema: InputSchema, input: unknown): Promise<unknown> {
  const result = (await schema["~standard"].validate(input ?? {})) as { value?: unknown; issues?: readonly { message: string; path?: readonly (PropertyKey | { key: PropertyKey })[] }[] };
  if (!result.issues) return result.value;
  const problems = result.issues.slice(0, 10).map(({ message, path }) => {
    const at = (path ?? []).map((part) => String(typeof part === "object" ? part.key : part)).join(".");
    return at ? `${at}: ${message}` : message;
  });
  throw new BadRequestException(problems);
}

/**
 * The context a tool is given for a call made in process: its caller, where
 * a request's verified token would be, and the signal that ends the call.
 * No tool reads more of a context than who calls it.
 */
function contextOf(name: string, caller: ToolCaller, signal: AbortSignal): McpContext {
  const context: Omit<McpContext, "server"> = {
    kind: "tool",
    name,
    transport: "http",
    era: "modern",
    authInfo: { token: "", clientId: "built-in", scopes: caller.scopes, extra: { access: caller } satisfies McpCaller },
    signal,
    reportProgress: () => Promise.resolve(),
  };
  return context as McpContext;
}
