import { Module } from "@nestjs/common";
import { ToolsModule } from "../mcp/tools.module.js";
import { QuestionsService } from "./questions.service.js";

/** Questions, which the built-in assistant answers by reading through the tools in process (ADR-0039). */
@Module({ imports: [ToolsModule], providers: [QuestionsService], exports: [QuestionsService] })
export class QuestionsModule {}
