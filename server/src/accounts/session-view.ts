import { Inject, Injectable } from "@nestjs/common";
import { CONFIG } from "../config.module.js";
import type { Config } from "../config.js";
import { LocationsService } from "../locations/locations.service.js";
import type { AccountView } from "./accounts.service.js";

/** The signed-in session as the REST API returns it, from reading it and from each route that signs someone in. */
export interface SessionView {
  account: AccountView;
  /**
   * Whether Questions are in use (#779): the server has a key for the model provider (ADR-0039) and at least one
   * Location answers Questions. The management interface shows Questions in its main nav only then. Read afresh each
   * time, so it follows a Location switched on or off; a key added or removed counts from the server's next start.
   */
  questionsInUse: boolean;
}

@Injectable()
export class SessionViews {
  constructor(
    private readonly locations: LocationsService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  async of(account: AccountView): Promise<SessionView> {
    return { account, questionsInUse: this.config.questions !== null && (await this.locations.answersQuestionsAnywhere()) };
  }
}
