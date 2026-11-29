import { BadRequestException, Controller, Get, Param, Query } from "@nestjs/common";
import { AllowStaff } from "../accounts/guards.js";
import { readQueryPage } from "../pagination.js";
import { type QuestionFilters, QuestionReadsService, readQuestionFilters } from "./question-reads.service.js";

/** The Questions asked, which every account reads, Staff and Viewers too (ticket #773). Nothing here changes one. */
@AllowStaff()
@Controller("api/questions")
export class QuestionsController {
  constructor(private readonly questions: QuestionReadsService) {}

  /** Newest first, filtered by Location, Machine and local time, as every record list is, and by Conversation. */
  @Get()
  list(@Query() query: Record<string, unknown>) {
    const { limit, offset } = readQueryPage(query);
    return this.questions.list(limit, offset, filtersOf(query));
  }

  /** Each Location's Questions and their tokens, over the whole list the same filters give. */
  @Get("totals")
  async totals(@Query() query: Record<string, unknown>) {
    return { totals: await this.questions.totals(filtersOf(query)) };
  }

  /** A Question, with its tool calls and House Guidance, and its Conversation in order. */
  @Get(":id")
  get(@Param("id") id: string) {
    return this.questions.get(id);
  }
}

function filtersOf(query: Record<string, unknown>): QuestionFilters {
  const problems: string[] = [];
  const filters = readQuestionFilters(query, problems);
  if (problems.length > 0) throw new BadRequestException(problems);
  return filters;
}
