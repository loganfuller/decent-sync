import "reflect-metadata";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAKE_API_KEY, type FakeProvider, startFakeProvider } from "./support/fake-provider.mjs";

// Questions as an instance stops (ticket #771, ADR-0039): a Question stored
// while the instance was already stopping, as one whose transaction was
// still under way when the gateway stopped running Questions, is ended as
// failed and stored, without the provider being asked anything. Through the
// built QuestionsService alone, with a scripted provider and a stand-in for
// the database that records the row's last write.

interface Piece {
  type: string;
  questionId: string;
  number: number;
  piece: string;
  ended?: string;
}

interface Service {
  stop(): void;
  answer(question: Record<string, unknown>, push: (piece: Piece) => void): Promise<void>;
}

const { QuestionsService } = createRequire(import.meta.url)("../dist/questions/questions.service.js") as {
  QuestionsService: new (config: unknown, prisma: unknown, tools: unknown, notifications: unknown) => Service;
};

describe("A Question an instance begins answering as it stops", () => {
  let provider: FakeProvider;
  beforeAll(async () => {
    provider = await startFakeProvider();
  });
  afterAll(() => provider?.close());

  it("is ended as failed, as interrupted, and stored, and the provider is asked nothing", async () => {
    const writes: unknown[][] = [];
    const prisma = { $executeRaw: (_sql: TemplateStringsArray, ...values: unknown[]) => (writes.push(values), Promise.resolve(1)) };
    // Tools that answer, so that the guard alone keeps the provider from being asked.
    const tools = {
      offered: () => [],
      call: (name: string) => Promise.resolve(name === "get_machine" ? { machine: { id: "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a", loadedRecipe: null } } : {}),
    };
    const config = { questions: { apiKey: FAKE_API_KEY, model: "claude-test", baseUrl: provider.url, maxToolCalls: 12, perHour: 30, timeLimitMs: 120_000 } };
    const service = new QuestionsService(config, prisma, tools, { subscribe: () => {} });
    service.stop();

    const pieces: Piece[] = [];
    await service.answer(
      {
        id: "0b9c4c1e-7d1f-4a43-9b8e-2f3c4d5e6f70",
        conversationId: "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f",
        machineId: "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a",
        location: { id: "3e4f5a6b-7c8d-4e9f-8a1b-2c3d4e5f6a7b", name: "Belmont", timeZone: "America/Chicago" },
        barista: null,
        language: "en",
        shotId: null,
        text: "Still there?",
        houseGuidance: "",
        earlier: [],
        askedAt: new Date(),
      },
      (piece) => pieces.push(piece),
    );

    expect(pieces).toEqual([{ type: "questionPiece", questionId: "0b9c4c1e-7d1f-4a43-9b8e-2f3c4d5e6f70", number: 1, piece: "end", ended: "failed", reason: "interrupted" }]);
    expect(provider.requests).toEqual([]);
    // The answer, the end piece's number, how it ended and why, its tool calls and tokens, for its row.
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual(["", 1, "failed", "interrupted", "[]", 0, 0, 0, 0, "0b9c4c1e-7d1f-4a43-9b8e-2f3c4d5e6f70"]);
  });
});
