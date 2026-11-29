import { ForbiddenException, Injectable } from "@nestjs/common";
import type { McpContext, McpTokenVerifier } from "@nestjs/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { ADMINS_ONLY } from "../accounts/guards.js";
import { NOTHING, type Scope } from "../accounts/scope.js";
import { type ConnectedAppAccess, ConnectedAppTokens } from "../connected-apps/access.js";
import { READ } from "../connected-apps/oauth.js";
import { AccountRole } from "../generated/prisma/client.js";

/**
 * A caller of the tools that is neither an account nor a Connected App: the
 * built-in assistant, which answers a barista's Question by calling the read
 * tools in process (ADR-0039). It has a Viewer's role and Scope and the
 * `read` scope alone, so every rule that binds a Viewer binds it: it changes
 * nothing, is given no other account's personal information, and reads no
 * Draft.
 */
export interface BuiltInCaller {
  builtIn: true;
  role: typeof AccountRole.VIEWER;
  scope: Scope;
  scopes: string[];
}

/** The built-in assistant, as the tools see it. */
export const BUILT_IN_ASSISTANT: BuiltInCaller = { builtIn: true, role: AccountRole.VIEWER, scope: NOTHING, scopes: [READ] };

/** Who a tool call acts as: an account through its Connected App, or the built-in assistant. */
export type ToolCaller = ConnectedAppAccess | BuiltInCaller;

/** What a tool call's `authInfo.extra` holds: who it acts as. */
export interface McpCaller {
  access: ToolCaller;
}

/**
 * The MCP endpoint's token verifier, which the MCP module calls on every
 * request, `tools/list` included: the access token of a Connected App that
 * still stands, with its scopes, expiry, resource, and the Connected App and
 * account it acts for (`ConnectedAppTokens`). Anything else is refused with
 * 401 and a challenge naming the protected resource metadata.
 */
@Injectable()
export class AccessTokenVerifier implements McpTokenVerifier {
  constructor(private readonly tokens: ConnectedAppTokens) {}

  async verifyAccessToken(token: string): Promise<AuthInfo | null> {
    const access = await this.tokens.verify(token);
    if (!access) return null;
    return {
      token,
      clientId: access.clientId,
      scopes: access.scopes,
      // The module compares it with this instance's clock: the time the token has left by PostgreSQL's, from now by this one.
      expiresAt: Math.floor(Date.now() / 1000 + access.secondsLeft),
      resource: new URL(access.resource),
      extra: { access } satisfies McpCaller,
    };
  }
}

/** Who a tool call acts as: as its access token was verified for this request, or the built-in assistant, called in process. */
export function callerOf(context: McpContext): ToolCaller {
  const caller = context.authInfo?.extra as McpCaller | undefined;
  // The module verifies every request's token before any tool is called, and an in-process call names its caller.
  if (!caller) throw new Error("A tool was called without a caller");
  return caller.access;
}

/** What only an account does through a tool is refused the built-in assistant, which has none. */
export const ACCOUNTS_ONLY = "The built-in assistant only reads: it changes nothing";

/**
 * The account a tool call that changes something acts as, through its
 * Connected App. The built-in assistant has neither, so it is refused, as a
 * Viewer is refused every change: a tool that changes something is never
 * offered to it, and this holds if one is called for it all the same.
 */
export function accountOf(context: McpContext): ConnectedAppAccess {
  const caller = callerOf(context);
  if ("builtIn" in caller) throw new ForbiddenException(ACCOUNTS_ONLY);
  return caller;
}

/**
 * Refuses a tool call for Admins only made as anyone else, with the REST
 * API's message, as `SessionGuard` refuses a route not marked for Staff.
 */
export function requireAdmin(context: McpContext): void {
  if (callerOf(context).role !== AccountRole.ADMIN) throw new ForbiddenException(ADMINS_ONLY);
}
