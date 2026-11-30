import { BadRequestException, Injectable } from "@nestjs/common";
import { QUESTION_ENDINGS, QUESTION_FAILURES } from "@decent-sync/protocol";
import * as z from "zod";
import { READ } from "../connected-apps/oauth.js";
import { type DetailedQuestion, type ListedQuestion, QuestionReadsService, readQuestionFilters } from "../questions/question-reads.service.js";
import { BudgetedTool, mostWithinBudget } from "./budget.js";
import { PAGED, page, pageOf, pageOutput } from "./paging.js";
import { periodBound, timeBound, timeRange, zonedTime } from "./times.js";

// The Questions baristas asked, read through an assistant app as the
// Questions page reads them, calling the same service (#773, ADR-0026).
// Every account reads every one. The built-in assistant is the one caller
// never given this tool (`builtInAssistant: false`), so that an answer it
// stored is not read back as a fact while it answers another (ADR-0039).

const id = z.string();
const tokens = {
  inputTokens: z.number().describe("Input tokens the provider counted that were neither read from its cache nor written to it."),
  outputTokens: z.number().describe("Output tokens, the model's thinking included."),
  cacheReadTokens: z.number().describe("Input tokens read from the provider's cache."),
  cacheWriteTokens: z.number().describe("Input tokens written to the provider's cache."),
};
const location = z.object({ id, name: z.string(), timeZone: z.string() });

const question = z.object({
  id,
  conversationId: id.describe("The Conversation it is in: a Question and its follow-ups on one tablet share one."),
  askedAt: z.string(),
  endedAt: z.string().nullable().describe("When it ended; null while it is being answered, and for one read as failed, out of time, that no instance has ended yet."),
  ended: z.enum(QUESTION_ENDINGS).nullable().describe("How it ended: finished, stopped by the barista, or failed; null while it is still being answered, its answer then as far as it is written."),
  reason: z.enum(QUESTION_FAILURES).nullable().describe("Why it failed; null unless it did."),
  machine: z.object({ id, name: z.string() }).describe("The Machine whose tablet it was asked on."),
  location: location.describe("The Location that Machine was at then. Its times are given with this time zone's offset."),
  barista: z.string().nullable().describe("The barista the tablet's Workflow named then; null where it named none."),
  language: z.string().describe("The language the answer was asked for in, a BCP 47 tag."),
  question: z.string().describe("What the barista typed."),
  answer: z.string().describe("What the built-in assistant answered: a record of what the barista was told, not a fact about the Machine or its Shots."),
  model: z.string().describe("The model that was asked."),
  ...tokens,
  toolCalls: z
    .array(z.object({ name: z.string(), input: z.unknown().describe("Its input, as the model gave it.") }))
    .optional()
    .describe("Only with details: each tool the built-in assistant called, in order, one it was refused among them. Never what a tool returned."),
  houseGuidance: z.string().optional().describe("Only with details: the Location's House Guidance as the model was given it; empty where there was none."),
  shotId: z.string().nullable().optional().describe("Only with details: the id of the Shot in the tablet's graph as it was asked, as its Skin gave it; null where it showed none."),
});

const findQuestionsInput = z.object({
  locationId: id.optional().describe("Questions asked at this Location."),
  machineId: id.optional().describe("Questions asked on this Machine's tablet."),
  conversationId: id.optional().describe("The Questions of this Conversation alone, as a Question gives it."),
  from: timeBound("Questions asked from this time on.", "A date, such as 2026-11-06, is that day at each Question's Location, in its own time zone."),
  to: timeBound("Questions asked up to this time, through the end of a day given as a date.", "A date, such as 2026-11-06, is that day at each Question's Location, in its own time zone."),
  period: periodBound("Questions asked"),
  details: z.boolean().default(false).describe("Also give each Question's tool calls, the House Guidance in force and the Shot in the graph."),
  ...page,
});
const findQuestionsOutput = z.object({
  ...pageOutput,
  questions: z.array(question),
  totals: z
    .object({ locations: z.array(z.object({ location, questions: z.number().int().describe("How many Questions match there."), ...tokens })) })
    .describe("Each Location's Questions and their tokens over everything that matches, not this page alone, by the Location's name; a Location with none is left out."),
});

@Injectable()
export class QuestionsTools {
  constructor(private readonly questions: QuestionReadsService) {}

  @BudgetedTool({
    name: "find_questions",
    // What the built-in assistant answered is never given back to it.
    builtInAssistant: false,
    title: "Find Questions",
    description: `Finds the Questions baristas asked the built-in assistant on their tablets, newest first, a page at a time, by Location, Machine, Conversation and time, each with its answer, how it ended, the model asked and the tokens it used, and with the token totals of each Location over everything that matches. A Question's input tokens are in three parts that do not overlap: inputTokens, neither read from the provider's cache nor written to it, cacheReadTokens, read from it at a lower price, and cacheWriteTokens, written to it; all the input it used is their sum. Its outputTokens include the model's thinking. With details, each also has the tools the built-in assistant called, with their inputs as the model gave them, unrounded, though their long text is cut as any other, and the House Guidance in force. An answer is what a barista was told, to review or summarise, and no evidence of how a Machine or a Shot was: read those with the other tools. To read one Conversation whole, give its conversationId: a follow-up is a later Question of the same Conversation. A page ends sooner rather than cut a Question's text, so only a Question too long to fit by itself is cut. ${PAGED} Times are ISO 8601, with the offset of the Question's Location's time zone.`,
    inputSchema: findQuestionsInput,
    outputSchema: findQuestionsOutput,
    annotations: { readOnlyHint: true },
    scopes: [READ],
    budget: {
      // What the built-in assistant read, as it asked: not rounded to hundredths, as a window of get_shot's would be, though
      // text the model wrote at length in an input is cut as any other.
      unrounded: ["/questions/*/toolCalls/*/input"],
      rest: "The management interface's Questions page shows a Question whole, and without details it has more room here.",
    },
  })
  async findQuestions(input: z.infer<typeof findQuestionsInput>): Promise<z.infer<typeof findQuestionsOutput>> {
    const { from, to, period, details, limit, offset, ...named } = input;
    const times = timeRange(from, to, period);
    const problems: string[] = [];
    const filters = { ...readQuestionFilters({ ...named, ...times.query }, problems), ...times.filters };
    if (problems.length > 0) throw new BadRequestException(problems);
    const [found, totals] = await Promise.all([this.questions.list(limit, offset, filters, details), this.questions.totals(filters)]);
    const questions = found.questions.map(questionOf);
    // As many Questions as fit whole, as an answer cut short is little to review or summarise: the guard would cut every
    // text before it ended the page sooner. One too long to fit alone is given by itself, for the guard to cut.
    const respond = (count: number) => ({ ...pageOf(found.total, offset, count), questions: questions.slice(0, count), totals: { locations: totals } });
    return respond(questions.length === 0 ? 0 : mostWithinBudget(1, questions.length, respond));
  }
}

/** A Question as the tool gives it: its times with its Location's offset. */
function questionOf(asked: ListedQuestion | DetailedQuestion): z.infer<typeof question> {
  const { timeZone } = asked.location;
  return { ...asked, askedAt: zonedTime(asked.askedAt, timeZone), endedAt: asked.endedAt && zonedTime(asked.endedAt, timeZone) };
}
