import { Module } from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import {
  AccountsController,
  InviteLinksController,
  InvitesController,
  PasswordResetLinksController,
  SessionController,
  SetupController,
} from "./accounts.controllers.js";
import { AccountsService } from "./accounts.service.js";
import { SameOriginGuard, SessionGuard } from "./guards.js";
import { InvitesService } from "./invites.service.js";
import { PasswordChecks, RetryAfterFilter } from "./password-checks.js";
import { PasswordResetsService } from "./password-resets.service.js";
import { LocationsModule } from "../locations/locations.module.js";
import { SessionViews } from "./session-view.js";
import { SessionsService } from "./sessions.service.js";
import { SignInLimiter } from "./sign-in-limiter.js";

/**
 * Accounts, sessions, invites and password resets for the management
 * interface and other REST clients. Its guards apply to every route:
 * cross-site state changes are refused first, then routes not marked
 * `@Public()` require a signed-in account, and an Admin unless marked
 * `@AllowStaff()`. The plugin's WebSocket authenticates with a Machine token
 * instead.
 */
@Module({
  imports: [LocationsModule],
  controllers: [
    SetupController,
    SessionController,
    AccountsController,
    InvitesController,
    InviteLinksController,
    PasswordResetLinksController,
  ],
  providers: [
    AccountsService,
    SessionsService,
    SessionViews,
    InvitesService,
    PasswordResetsService,
    SignInLimiter,
    PasswordChecks,
    { provide: APP_GUARD, useClass: SameOriginGuard },
    { provide: APP_GUARD, useClass: SessionGuard },
    { provide: APP_FILTER, useClass: RetryAfterFilter },
  ],
})
export class AccountsModule {}
