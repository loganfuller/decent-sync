import { Injectable } from "@nestjs/common";
import * as z from "zod";
import { READ } from "../connected-apps/oauth.js";
import { LocationsService } from "../locations/locations.service.js";
import { MachinesService } from "../machines/machines.service.js";
import { BudgetedTool } from "./budget.js";

const locationsOutput = z.object({
  locations: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      timeZone: z.string().describe("Its IANA time zone, such as America/Chicago. A day at the Location is a day in this zone."),
      triesDrafts: z.boolean().describe("Whether Drafts may be tried at it: only a Machine at such a Location can follow a Draft."),
      answersQuestions: z.boolean().describe("Whether the built-in assistant answers Questions baristas ask on the tablets of its Machines. Off until an Admin switches it on."),
      houseGuidance: z.string().describe("Its House Guidance: the Location's own text, added to every Question asked there. Empty for none."),
      machines: z.array(z.object({ id: z.string(), name: z.string() })).describe("The Machines at it now, by name."),
    }),
  ),
});

/**
 * Locations, read through an assistant as the REST API reads them, calling
 * the same services (ADR-0026), with the Machines at each; `MachinesTools`
 * reads the Machines themselves. Every account reads every Location, as
 * through the REST API.
 */
@Injectable()
export class LocationsTools {
  constructor(
    private readonly locations: LocationsService,
    private readonly machines: MachinesService,
  ) {}

  @BudgetedTool({
    name: "list_locations",
    reads: "locations",
    title: "List Locations",
    description:
      "Lists every Location, by name, with its IANA time zone, in which a day at the Location is counted, whether Drafts may be tried at it, whether it answers Questions, its House Guidance, and the Machines at it now.",
    outputSchema: locationsOutput,
    annotations: { readOnlyHint: true },
    scopes: [READ],
  })
  async listLocations(): Promise<z.infer<typeof locationsOutput>> {
    const [locations, machines] = await Promise.all([this.locations.list(), this.machines.list()]);
    return {
      locations: locations.map((location) => ({
        id: location.id,
        name: location.name,
        timeZone: location.timeZone,
        triesDrafts: location.triesDrafts,
        answersQuestions: location.answersQuestions,
        houseGuidance: location.houseGuidance,
        machines: machines.filter((machine) => machine.location?.id === location.id).map((machine) => ({ id: machine.id, name: machine.name })),
      })),
    };
  }
}
