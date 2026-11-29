import { Injectable } from "@nestjs/common";
import { type NotServed, type SkinAnswer, type SkinBatchBrought, type SkinReference, type SkinRefusal, type SkinRequest, type SkinShotEdited, type SkinStatus } from "@decent-sync/protocol";
import { Prisma } from "../generated/prisma/client.js";
import { BatchScansService, type Scanned, TRY_AGAIN } from "../library/batch-scans.service.js";
import { INTAKE_TRANSACTION, lockHeldMachine } from "../library/intake.js";
import { RecipeEditsService } from "../library/recipe-edits.service.js";
import { PrismaService } from "../prisma.service.js";
import { type AskedQuestion, QuestionsService } from "../questions/questions.service.js";
import { type DueCopy, recipeReference, referenceCopiesDue } from "../shots/location-references.js";
import { type AskingTablet, locationShot, locationShots } from "../shots/location-shots.js";
import { ShotEditsService } from "../shots/shot-edits.service.js";
import type { ShotEditFields } from "../shots/shot-edits.js";
import { lockShot } from "../shots/shots.service.js";
import type { Identity } from "../sync/identity.js";

// What a plugin asks the server for a Skin on its tablet (ADR-0030,
// milestone 8). A Skin calls an HTTP endpoint of the plugin's, the plugin
// sends a `request` over its connection, and the sync gateway has it
// answered here, in its turn among the connection's frames, so after the
// deliveries that arrived before it are stored. A request is never stored or
// remembered: each is read afresh and answered once.
//
// Only a Machine that takes part in the Library is served: one at a
// Location, with sharing on, connected as itself. That is where the tablet
// writer writes (`tabletDue` in library/tablet-due.ts, and the gateway, which
// gives a mismatched connection no writer). `status` says so, and why not.
//
// And only the connection holding its Machine is answered, as only it is
// written to: each answer is read with that checked in the same statement,
// or the same snapshot, so it holds on any instance (ADR-0016).
//
// A served Machine's tablet reads its Location's Shots (ticket #509,
// shots/location-shots.ts): a page of them, and any one of them whole. A
// Machine that is not served is refused each with why `status` says it is
// not, and a served one a Shot its list does not list as no such Shot,
// whether or not the server holds it.
//
// It reads the Reference Shot of any Recipe of its Location too (ticket
// #510, shots/location-references.ts), whichever Location pulled it, and
// any other Recipe is refused as no such Recipe. And it keeps a copy of the
// Reference Shot of each Recipe in a slot there, which the connection's
// `ReferenceCopies` sends as `referenceCopiesDue` here finds them due.
//
// Three asks change something. `chooseReference` makes a Shot the tablet may
// read whole the Reference Shot of one of its Location's Recipes (ticket
// #511, amending ADR-0029), through the service the management interface
// and an assistant's tool choose one through (`RecipeEditsService`). And
// `editShot` sets the rating, the note or both of a Shot its list lists
// (ticket #515, ADR-0031), through the service the REST API's route and an
// assistant's tool edit one through (`ShotEditsService`), kept with its
// Machine and tablet and no account. Its plugin asks only for a Shot its
// tablet doesn't hold, and writes the ones it does through Decaid. And
// `bringBatch` matches the text of a QR code a Skin scanned to a Bean Batch,
// and brings that batch to the Location its Machine is served at (ticket
// #708, amending ADR-0030 and ADR-0008), by a Batch Move of all from the one
// other Location it is at, or by adding it (`BatchScansService`), kept with
// its Machine and tablet, the barista its Workflow named and no account. Each is
// made while its request is handled or not at all: nothing of it is kept to
// make later. Its answer may still be lost on the way, as when the
// connection closes meanwhile, so a plugin that sent the request and has no
// answer can't tell its Skin whether it was made.
//
// `question` puts a barista's Question to the built-in assistant (ticket
// #771, ADR-0039): it is stored here, in the transaction that finds
// Questions offered to the Machine, and answered at once with its id and its
// Conversation's. Its answer is not this request's: the gateway has it
// answered afterwards, in pieces (`Answered.question`). `conversation` reads
// a Conversation of the connection's Machine, and `stopQuestion` asks for a
// Question of its to be stopped, wherever it is answered (ticket #772).

/** How many times a scanned batch is brought anew where its Locations changed under it, before the request is left unanswered. */
const BRING_ATTEMPTS = 5;

/** The connection a request arrived on: its session, its token's Machine, its tablet, and who that tablet is, as its hello settled it. */
export interface AskingConnection {
  sessionId: string;
  machineId: string;
  tabletId: string;
  identity: Identity;
}

/** A request's answer, and, for a Question it stored, that Question, which is still to be answered. */
export interface Answered {
  answer: SkinAnswer;
  question?: AskedQuestion;
}

@Injectable()
export class SkinRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly recipeEdits: RecipeEditsService,
    private readonly shotEdits: ShotEditsService,
    private readonly batchScans: BatchScansService,
    private readonly questions: QuestionsService,
  ) {}

  /**
   * Answers a request, as things stand now. Null where the connection no
   * longer holds its Machine, as once another hello has taken it and before
   * this instance is told: the request has no answer, and the connection is
   * to be ended.
   */
  async answer(connection: AskingConnection, request: SkinRequest): Promise<Answered | null> {
    if (request.ask !== "question") {
      const answer = await this.answerNow(connection, request);
      return answer && { answer };
    }
    const { text, language, barista = null, shotId = null, conversationId = null } = request;
    const outcome = await this.ask(connection, { text, language, barista, shotId, conversationId });
    if (outcome === null) return null;
    const answer = { type: "answer", id: request.id, ask: "question" } as const;
    if ("refused" in outcome) return { answer: { ...answer, refused: outcome.refused } };
    return { answer: { ...answer, result: { questionId: outcome.question.id, conversationId: outcome.question.conversationId } }, question: outcome.question };
  }

  /**
   * Stores a Question asked on the connection's tablet (ticket #771), where
   * Questions are offered to its Machine: it is served, its Location answers
   * them, and the server has a key for the model provider, and where its
   * Machine's limits allow one (`QuestionsService.store`, ticket #772); or
   * says why it is refused; or null as `answer` gives it. Whether they are offered and
   * the Question's row are of one transaction, which holds the Machine's row
   * as a choice of a Reference Shot does (`chooseReference`), so a Question
   * is stored only for the connection holding a Machine at that Location as
   * it commits, with the Location it was at.
   */
  private ask(
    connection: AskingConnection,
    asked: { text: string; language: string; barista: string | null; shotId: string | null; conversationId: string | null },
  ): Promise<{ question: AskedQuestion } | { refused: SkinRefusal } | null> {
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockHeldMachine(tx, connection))) return null;
      const status = await this.status(tx, connection);
      if (status === null) return null;
      if (status.notServed !== undefined || status.location === null) return { refused: status.notServed ?? "captureOnly" };
      if (status.questions !== true) return { refused: "questionsNotOffered" };
      return this.questions.store(tx, { machineId: connection.machineId, tabletId: connection.tabletId, locationId: status.location.id, ...asked });
    }, INTAKE_TRANSACTION);
  }

  /**
   * Whether the connection may read and stop its Machine's Questions: it
   * holds its Machine as itself. Whether Questions are still offered to the
   * Machine is not asked, so a Conversation begun while they were is still
   * read, and a Question still stopped, once its Location is switched off
   * or the Machine has left it. Null as `answer` gives it.
   */
  private async ownsQuestions(connection: AskingConnection): Promise<{ refused: NotServed } | "owns" | null> {
    const status = await this.status(this.prisma, connection);
    if (status === null) return null;
    return status.notServed === "hardwareMismatch" ? { refused: "hardwareMismatch" } : "owns";
  }

  /** Answers a request whose answer is all there is to it: every ask but a Question. */
  private async answerNow(connection: AskingConnection, request: Exclude<SkinRequest, { ask: "question" }>): Promise<SkinAnswer | null> {
    const answer = { type: "answer", id: request.id } as const;
    switch (request.ask) {
      case "conversation": {
        const owns = await this.ownsQuestions(connection);
        if (owns === null) return null;
        if (owns !== "owns") return { ...answer, ask: "conversation", ...owns };
        const result = await this.questions.conversation(connection.machineId, request.conversationId);
        return result ? { ...answer, ask: "conversation", result } : { ...answer, ask: "conversation", refused: "noSuchConversation" };
      }
      case "stopQuestion": {
        const owns = await this.ownsQuestions(connection);
        if (owns === null) return null;
        if (owns !== "owns") return { ...answer, ask: "stopQuestion", ...owns };
        const result = await this.questions.askStop(connection.machineId, request.questionId);
        return result ? { ...answer, ask: "stopQuestion", result } : { ...answer, ask: "stopQuestion", refused: "noSuchQuestion" };
      }
      case "status": {
        const result = await this.status(this.prisma, connection);
        return result && { ...answer, ask: "status", result };
      }
      case "shots": {
        const outcome = await this.served(connection, async (db, asking) => {
          const result = await locationShots(db, asking, request.limit, request.cursor);
          return result ? { result } : { refused: "invalidCursor" as const };
        });
        return outcome && { ...answer, ask: "shots", ...outcome };
      }
      case "shot": {
        const outcome = await this.served(connection, async (db, asking) => {
          const result = await locationShot(db, asking, request.shotId);
          return result ? { result } : { refused: "noSuchShot" as const };
        });
        return outcome && { ...answer, ask: "shot", ...outcome };
      }
      case "reference": {
        const outcome = await this.served(connection, async (db, asking) => {
          const result = await recipeReference(db, asking, request.recipeId);
          return result ? { result } : { refused: "noSuchRecipe" as const };
        });
        return outcome && { ...answer, ask: "reference", ...outcome };
      }
      case "chooseReference": {
        const outcome = await this.chooseReference(connection, request.recipeId, request.shotId);
        return outcome && { ...answer, ask: "chooseReference", ...outcome };
      }
      case "editShot": {
        const { rating, note } = request;
        const outcome = await this.editShot(connection, request.shotId, { ...(rating !== undefined && { rating }), ...(note !== undefined && { note }) });
        return outcome && { ...answer, ask: "editShot", ...outcome };
      }
      case "bringBatch": {
        const scanned = request.text !== undefined ? { text: request.text } : { batchId: request.batchId! };
        const outcome = await this.bringBatch(connection, scanned, request.barista ?? null);
        return outcome && { ...answer, ask: "bringBatch", ...outcome };
      }
    }
  }

  /**
   * Matches what a scan on the connection's tablet asks for, the text its
   * code held or the batch a barista chose, and brings the one batch it
   * names to the Location the connection's Machine is served at (ticket
   * #708); or says that it matched several, or none; or why it is refused;
   * or null as `answer` gives it. Whether the Machine is served and where,
   * and the change, are of one transaction, which holds the Machine's row
   * as a choice of a Reference Shot does (`chooseReference`), so a batch is
   * brought only by the connection holding a Machine that is served at that
   * Location as it commits. A batch whose Locations changed as it was being
   * brought is brought in a transaction of its own, a few times at most
   * (`TRY_AGAIN`): each is a change of where one batch is made within the
   * milliseconds between a read and a lock.
   */
  private async bringBatch(connection: AskingConnection, scanned: Scanned, barista: string | null): Promise<{ result: SkinBatchBrought } | { refused: SkinRefusal } | null> {
    for (let attempt = 1; ; attempt++) {
      const outcome = await this.prisma.$transaction(async (tx) => {
        if (!(await lockHeldMachine(tx, connection))) return null;
        const status = await this.status(tx, connection);
        if (status === null) return null;
        if (status.notServed !== undefined || status.location === null) return { refused: status.notServed ?? ("captureOnly" as const) };
        const result = await this.batchScans.bring(tx, scanned, { locationId: status.location.id, machineId: connection.machineId, tabletId: connection.tabletId, barista });
        return result === TRY_AGAIN ? TRY_AGAIN : { result };
      }, INTAKE_TRANSACTION);
      if (outcome !== TRY_AGAIN) return outcome;
      if (attempt === BRING_ATTEMPTS) throw new Error("A scanned Bean Batch's Locations kept changing as it was brought to a Machine's");
    }
  }

  /**
   * Sets the rating, the note or both of one of the Shots at the Location
   * the connection's Machine is served at, as a Skin on its tablet edited
   * it (ticket #515), and gives the Shot's rating and note as they then
   * are; or why the edit is refused, a Shot its list doesn't list as no
   * such Shot; or null as `answer` gives it. Whether the Machine is served
   * and where, and the edit, are of one transaction, which holds the
   * Machine's row as a choice of a Reference Shot does (`chooseReference`),
   * so an edit is made only by the connection holding a Machine that is
   * served at the Shot's Location as it commits. The Shot's lock is taken
   * before that row, as storing a Shot takes them, crediting it
   * (`ShotsService.store`), so the two never wait on each other.
   */
  private editShot(connection: AskingConnection, shotId: string, fields: ShotEditFields): Promise<{ result: SkinShotEdited } | { refused: SkinRefusal } | null> {
    return this.prisma.$transaction(async (tx) => {
      await lockShot(tx, shotId);
      if (!(await lockHeldMachine(tx, connection))) return null;
      const status = await this.status(tx, connection);
      if (status === null) return null;
      if (status.notServed !== undefined || status.location === null) return { refused: status.notServed ?? "captureOnly" };
      const result = await this.shotEdits.makeOnTablet(tx, shotId, fields, { locationId: status.location.id, machineId: connection.machineId, tabletId: connection.tabletId });
      return result ? { result } : { refused: "noSuchShot" };
    }, INTAKE_TRANSACTION);
  }

  /**
   * Makes the Shot the Reference Shot of one of the Recipes of the Location
   * the connection's Machine is served at, as its tablet chose it (ticket
   * #511), and gives the Recipe's reference as it then is, as `reference`
   * reads it; or why the choice is refused; or null as `answer` gives it.
   * Whether the Machine is served and where, the choice and the reference
   * read after it are of one transaction, which takes the locks every
   * change of a Recipe takes, so it reads each as committed then, where a
   * read's snapshot would fail the choice whenever another change came
   * first. It holds the Machine's row first, as a tablet's report does
   * (`lockHeldMachine`): a hello taking the Machine, a move and a sharing
   * switch each take that lock, so each waits for the choice or came before
   * it, and a choice is made only by the connection holding a Machine that
   * is served at the Recipe's Location as it commits.
   */
  private chooseReference(connection: AskingConnection, recipeId: string, shotId: string): Promise<{ result: SkinReference } | { refused: SkinRefusal } | null> {
    return this.prisma.$transaction(async (tx) => {
      if (!(await lockHeldMachine(tx, connection))) return null;
      const status = await this.status(tx, connection);
      if (status === null) return null;
      if (status.notServed !== undefined || status.location === null) return { refused: status.notServed ?? "captureOnly" };
      const asking = { locationId: status.location.id, tabletId: connection.tabletId };
      const refused = await this.recipeEdits.chooseReferenceShotOnTablet(tx, recipeId, shotId, { ...asking, machineId: connection.machineId });
      if (refused) return { refused };
      const result = await recipeReference(tx, asking, recipeId);
      // The Recipe was found at this Location and is locked, and a Recipe never changes Location, so it is read. Were
      // it not, nothing is kept of the choice.
      if (!result) throw new Error("A Recipe whose Reference Shot was chosen is no longer its Location's");
      return { result };
    }, INTAKE_TRANSACTION);
  }

  /**
   * The Reference Shot copies the connection's tablet is due, given the
   * version it holds for each slot: those of the Location its Machine is
   * served at now, and nothing for every slot of a Machine that is not
   * served, as once it is made capture-only, read in one snapshot. Null
   * where the connection no longer holds its Machine.
   */
  referenceCopiesDue(connection: AskingConnection, held: ReadonlyMap<number, string>): Promise<DueCopy[] | null> {
    return this.prisma.$transaction(
      async (tx) => {
        const status = await this.status(tx, connection);
        if (status === null) return null;
        const servedAt = status.notServed === undefined ? status.location : null;
        return referenceCopiesDue(tx, servedAt && { locationId: servedAt.id, tabletId: connection.tabletId }, held);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * What `read` gives of the Location the connection's Machine is served
   * at, for its tablet; or, for a Machine that is not served, why it is
   * refused; or null as `answer` gives it. Whether it is served, and what is
   * read, are of one snapshot, so a Machine moved meanwhile is answered as
   * of before or after, and never with one Location's Shots as another's.
   */
  private served<T>(connection: AskingConnection, read: (db: Prisma.TransactionClient, asking: AskingTablet) => Promise<T>): Promise<T | { refused: NotServed } | null> {
    return this.prisma.$transaction(
      async (tx) => {
        const status = await this.status(tx, connection);
        if (status === null) return null;
        if (status.notServed !== undefined || status.location === null) return { refused: status.notServed ?? "captureOnly" };
        return read(tx, { locationId: status.location.id, tabletId: connection.tabletId });
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * Whether the connection's Machine is served, with its Machine and the
   * Location it is at now, and whether Questions are offered to it: it is
   * served, its Location answers them, and the server has a key for the
   * model provider (ticket #771). A mismatched connection reports hardware that is
   * a Pending Machine's or another Machine's, so it is not its token's
   * Machine's own: it is told so, and named neither.
   */
  private async status(db: Prisma.TransactionClient, { sessionId, machineId, identity }: AskingConnection): Promise<SkinStatus | null> {
    const [machine] = await db.$queryRaw<{ name: string; sharing: boolean; locationId: string | null; locationName: string | null; answersQuestions: boolean | null }[]>`
      SELECT machines.name, machines.sharing, locations.id AS "locationId", locations.name AS "locationName", locations.answers_questions AS "answersQuestions"
      FROM machines
      LEFT JOIN LATERAL (
        SELECT location_id FROM location_assignments WHERE machine_id = machines.id ORDER BY effective_from DESC LIMIT 1
      ) AS latest ON true
      LEFT JOIN locations ON locations.id = latest.location_id
      WHERE machines.id = ${machineId}::uuid AND machines.connected_session_id = ${sessionId}::uuid`;
    if (!machine) return null;
    if (identity.kind === "mismatch") return { served: false, notServed: "hardwareMismatch", machine: null, location: null, questions: false };
    const location = machine.locationId === null || machine.locationName === null ? null : { id: machine.locationId, name: machine.locationName };
    const served = machine.sharing && location !== null;
    const questions = served && this.questions.enabled && machine.answersQuestions === true;
    return { served, ...(served ? {} : { notServed: "captureOnly" as const }), machine: { id: machineId, name: machine.name }, location, questions };
  }
}
