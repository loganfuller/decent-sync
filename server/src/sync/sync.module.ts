import { Module } from "@nestjs/common";
import { CollectionsModule } from "../collections/collections.module.js";
import { LibraryModule } from "../library/library.module.js";
import { LiveViewModule } from "../live-view/live-view.module.js";
import { MachineEventsModule } from "../machine-events/machine-events.module.js";
import { MachinesModule } from "../machines/machines.module.js";
import { QuestionsModule } from "../questions/questions.module.js";
import { SetAsideDeliveriesModule } from "../set-aside-deliveries/set-aside-deliveries.module.js";
import { SettingsEditsModule } from "../settings-edits/settings-edits.module.js";
import { SoftwareActionsModule } from "../software-actions/software-actions.module.js";
import { ShotsModule } from "../shots/shots.module.js";
import { SkinRequestsService } from "../skin-requests/skin-requests.service.js";
import { SteamRecordsModule } from "../steam-records/steam-records.module.js";
import { SyncGateway } from "./sync.gateway.js";

/** The plugin's WebSocket endpoint. It authenticates with Machine tokens, not sessions. */
@Module({
  imports: [MachinesModule, ShotsModule, SteamRecordsModule, MachineEventsModule, CollectionsModule, SetAsideDeliveriesModule, SettingsEditsModule, SoftwareActionsModule, LiveViewModule, LibraryModule, QuestionsModule],
  providers: [SyncGateway, SkinRequestsService],
})
export class SyncModule {}
