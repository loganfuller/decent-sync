import { Module } from "@nestjs/common";
import { QuestionReadsService } from "./question-reads.service.js";
import { QuestionsController } from "./questions.controller.js";

/**
 * Reading the Questions asked (ticket #773): the REST routes, and the
 * service the tool that reads Questions calls. A module of its own, which
 * the tools' module imports, as `QuestionsModule` imports the tools'.
 */
@Module({ controllers: [QuestionsController], providers: [QuestionReadsService], exports: [QuestionReadsService] })
export class QuestionReadsModule {}
