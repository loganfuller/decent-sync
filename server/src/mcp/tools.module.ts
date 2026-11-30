import { Module } from "@nestjs/common";
import { CollectionsModule } from "../collections/collections.module.js";
import { LibraryModule } from "../library/library.module.js";
import { LocationsModule } from "../locations/locations.module.js";
import { MachineEventsModule } from "../machine-events/machine-events.module.js";
import { MachinesModule } from "../machines/machines.module.js";
import { QuestionReadsModule } from "../questions/question-reads.module.js";
import { SettingsEditsModule } from "../settings-edits/settings-edits.module.js";
import { ShotsModule } from "../shots/shots.module.js";
import { SoftwareActionsModule } from "../software-actions/software-actions.module.js";
import { SteamRecordsModule } from "../steam-records/steam-records.module.js";
import { InProcessTools } from "./in-process-tools.js";
import { TOOL_PROVIDERS } from "./tools.js";

/**
 * The tools themselves (`TOOL_PROVIDERS`), thin and grouped by area, each
 * calling the server's services, with `InProcessTools`, which calls them in
 * process. Part of every server, whether or not assistants connect: the MCP
 * endpoint serves these to assistant apps while MCP_ENABLED is on
 * (`McpEndpointModule`), and the built-in assistant reads through them
 * either way (ADR-0039).
 */
@Module({
  imports: [LocationsModule, LibraryModule, MachinesModule, MachineEventsModule, CollectionsModule, SettingsEditsModule, SoftwareActionsModule, ShotsModule, SteamRecordsModule, QuestionReadsModule],
  providers: [...TOOL_PROVIDERS, InProcessTools],
  exports: [InProcessTools],
})
export class ToolsModule {}
