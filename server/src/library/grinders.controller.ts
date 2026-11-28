import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from "@nestjs/common";
import { AllowStaff, CurrentScope, CurrentSession } from "../accounts/guards.js";
import type { Scope } from "../accounts/scope.js";
import type { SignedIn } from "../accounts/sessions.service.js";
import { PrismaService } from "../prisma.service.js";
import { hardDelete } from "./hard-deletes.js";
import { type HistoryView, HistoryService, readHistoryField } from "./history.service.js";
import { managementEditor } from "./history.js";
import { readArchived, readContentEdit, readGrinderLocation, readNewContent } from "./item-input.js";
import { LibraryEditsService } from "./library-edits.service.js";
import { type GrinderSummary, type GrinderView, GrindersService, readGrinderId } from "./grinders.service.js";

/**
 * The Library's Grinders, and the Location each belongs to. Staff read them,
 * and Archive and restore them, as Admins do, but create and edit them only
 * at their own Locations; only an Admin hard-deletes one.
 */
@Controller("api/grinders")
export class GrindersController {
  constructor(
    private readonly grinders: GrindersService,
    private readonly history: HistoryService,
    private readonly edits: LibraryEditsService,
    private readonly prisma: PrismaService,
  ) {}

  @AllowStaff()
  @Get()
  async list(@CurrentScope() scope: Scope): Promise<{ grinders: GrinderSummary[] }> {
    return { grinders: await this.grinders.list(scope) };
  }

  /** Creates a Grinder at a Location: `{ locationId, content }`, its model required. */
  @AllowStaff()
  @Post()
  async create(@Body() body: unknown, @CurrentSession() session: SignedIn): Promise<{ grinder: GrinderView }> {
    const locationId = readGrinderLocation(body);
    const id = await this.edits.createGrinder(locationId, readNewContent("grinder", body), managementEditor(session.account.id), session.scope);
    return { grinder: await this.grinders.get(id, session.scope) };
  }

  @AllowStaff()
  @Get(":id")
  async get(@Param("id") id: string, @CurrentScope() scope: Scope): Promise<{ grinder: GrinderView }> {
    return { grinder: await this.grinders.get(readGrinderId(id), scope) };
  }

  /** Edits its content: `{ content }`, each field to change, null to clear it. */
  @AllowStaff()
  @Patch(":id")
  async edit(@Param("id") id: string, @Body() body: unknown, @CurrentSession() session: SignedIn): Promise<{ grinder: GrinderView }> {
    const grinderId = readGrinderId(id);
    await this.edits.editGrinder(grinderId, readContentEdit("grinder", body), managementEditor(session.account.id), session.scope);
    return { grinder: await this.grinders.get(grinderId, session.scope) };
  }

  /** Archives it or restores it: `{ archived }`. */
  @AllowStaff()
  @Put(":id/archived")
  async archive(@Param("id") id: string, @Body() body: unknown, @CurrentSession() session: SignedIn): Promise<{ grinder: GrinderView }> {
    const grinderId = readGrinderId(id);
    await this.edits.archiveGrinder(grinderId, readArchived(body), managementEditor(session.account.id));
    return { grinder: await this.grinders.get(grinderId, session.scope) };
  }

  /** Deletes it from the Library and every tablet that holds it, unless a Shot names it. Admins only. */
  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") id: string): Promise<void> {
    await hardDelete(this.prisma, "grinder", readGrinderId(id));
  }

  /** Its history (ADR-0020, ADR-0033): its versions, the latest taken in first, and its Lost Edits, the latest lost first, or those of the field its query names. */
  @AllowStaff()
  @Get(":id/history")
  async versions(@Param("id") id: string, @Query() query: Record<string, unknown>, @CurrentScope() scope: Scope): Promise<HistoryView> {
    return this.history.history({ kind: "grinder", id: readGrinderId(id) }, scope, readHistoryField(query));
  }
}
