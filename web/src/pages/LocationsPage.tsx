import { type FormEvent, useCallback, useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { useAuth, useIsAdmin, useStaffLocationIds } from "@/auth";
import { CardTitleWithInfo, InfoTip, PageTitleWithInfo } from "@/components/info-tip";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { api, type Location } from "@/lib/api";

const TIME_ZONE_LIST = "time-zones";

/** The longest House Guidance the server takes (MAX_HOUSE_GUIDANCE_LENGTH in protocol/). */
const MAX_HOUSE_GUIDANCE_LENGTH = 4000;

/**
 * Locations: creating them, and renaming them, changing their time zone, marking them for trying Drafts (#581), switching
 * on that Questions are answered there and writing their House Guidance (#771), each opening its page. Only Admins change
 * them; every account reads each one's settings, and Staff see which they work at.
 */
export function LocationsPage() {
  const isAdmin = useIsAdmin();
  const { refresh: refreshSession } = useAuth();
  const worksAt = useStaffLocationIds();
  const [locations, setLocations] = useState<Location[]>();
  const [timeZones, setTimeZones] = useState<string[]>([]);
  // Whether the server has a key for the model provider; undefined from the previous release's server, which answers no Question.
  const [questionsAvailable, setQuestionsAvailable] = useState<boolean>();
  const [loadError, setLoadError] = useState<string>();
  const [editing, setEditing] = useState<string>();
  // Remounts the new-Location form, clearing it, after each creation.
  const [created, setCreated] = useState(0);

  const reload = useCallback(async () => {
    try {
      const listed = await api<{ locations: Location[]; questionsAvailable?: boolean }>("GET", "/locations");
      setLocations(listed.locations);
      setQuestionsAvailable(listed.questionsAvailable);
      setLoadError(undefined);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : "The Locations could not be loaded");
    }
  }, []);

  useEffect(() => {
    void reload();
    // Only for the forms, which only Admins have.
    if (!isAdmin) return;
    api<{ timeZones: string[] }>("GET", "/time-zones").then(
      ({ timeZones }) => setTimeZones(timeZones),
      // Only suggestions are lost; the server still checks what is entered.
      () => setTimeZones([]),
    );
  }, [reload, isAdmin]);

  async function create(values: LocationValues) {
    await api("POST", "/locations", values);
    setCreated((count) => count + 1);
    await reload();
  }

  async function update(id: string, values: LocationValues) {
    const answeredQuestions = locations?.find((each) => each.id === id)?.answersQuestions;
    const { location } = await api<{ location: Location }>("PATCH", `/locations/${id}`, values);
    // The previous release's instance, which may answer during a deploy (ADR-0025), saves the rest and knows neither of
    // these settings: said, rather than shown as saved.
    if ((values.answersQuestions !== undefined || values.houseGuidance !== undefined) && location.answersQuestions === undefined) {
      await reload();
      throw new Error("The server is being upgraded, and the instance that answered could not save whether Questions are answered here or the House Guidance. Save again in a moment.");
    }
    setEditing(undefined);
    // The session says whether Questions are in use, which the main nav follows: switching on the first Location, or off
    // the last, shows or hides its link at once. Read only when the switch changed, and a read the server doesn't answer
    // leaves the page as it is: the save is done, and the next read of the session catches the nav up.
    const switched = values.answersQuestions !== undefined && values.answersQuestions !== answeredQuestions;
    await Promise.all([reload(), switched && refreshSession({ keepOnFailure: true })]);
  }

  return (
    <section className="grid gap-6">
      <div className="grid gap-1">
        <PageTitleWithInfo title="Locations">
          <p>
            The sites where your machines are used. Each Location's time zone sets the local times shown for it, and its page shows its
            Recipes and Machines.
          </p>
        </PageTitleWithInfo>
      </div>

      <datalist id={TIME_ZONE_LIST}>
        {timeZones.map((zone) => (
          <option key={zone} value={zone} />
        ))}
      </datalist>

      {isAdmin && (
        <Card className="max-w-xl">
          <CardHeader>
            <CardTitleWithInfo title="New Location">
              <p>The time zone starts as this browser's.</p>
            </CardTitleWithInfo>
          </CardHeader>
          <CardContent>
            <LocationForm
              key={created}
              label="New Location"
              initial={{ name: "", timeZone: browserTimeZone() }}
              submitLabel="Create Location"
              onSubmit={create}
            />
          </CardContent>
        </Card>
      )}

      {loadError && (
        <Alert variant="destructive">
          <AlertDescription>{loadError}</AlertDescription>
        </Alert>
      )}
      {locations?.length === 0 && <p className="text-muted-foreground">No Locations yet.</p>}
      {locations && locations.length > 0 && (
        <ul aria-label="Locations" className="grid max-w-xl divide-y rounded-lg border">
          {locations.map((location) => (
            <li key={location.id} className="p-4">
              {editing === location.id && isAdmin ? (
                <LocationForm
                  label={`Edit ${location.name}`}
                  initial={location}
                  questionsAvailable={questionsAvailable}
                  submitLabel="Save"
                  onSubmit={(values) => update(location.id, values)}
                  onCancel={() => setEditing(undefined)}
                />
              ) : (
                <div className="flex items-start gap-4">
                  <div className="grid flex-1 gap-0.5">
                    <span className="flex items-center gap-2 font-medium">
                      <Link to={`/locations/${location.id}`} className="underline-offset-4 hover:underline">
                        {location.name}
                      </Link>
                      {worksAt.has(location.id) && <Badge variant="secondary">You work here</Badge>}
                    </span>
                    <span className="text-sm text-muted-foreground">
                      {location.timeZone}
                      {location.triesDrafts && " · Drafts may be tried here"}
                      {location.answersQuestions && questionsAvailable !== false && " · Questions are answered here via AI"}
                    </span>
                    {location.houseGuidance && (
                      <div className="mt-2 grid gap-1 text-sm" role="group" aria-label={`House Guidance of ${location.name}`}>
                        <span className="font-medium">House Guidance</span>
                        <p className="whitespace-pre-wrap break-words text-muted-foreground">{location.houseGuidance}</p>
                      </div>
                    )}
                  </div>
                  {isAdmin && (
                    <Button
                      variant="outline"
                      size="sm"
                      aria-label={`Edit ${location.name}`}
                      onClick={() => setEditing(location.id)}
                    >
                      Edit
                    </Button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

interface LocationValues {
  name: string;
  timeZone: string;
  /** Whether Drafts may be tried there (#581); left as it is where not given, as by the new-Location form. */
  triesDrafts?: boolean;
  /** Whether Questions are answered there, and its House Guidance (#771); each left as it is where not given. */
  answersQuestions?: boolean;
  houseGuidance?: string;
}

/** A Location's name and time zone, suggesting time zones the server accepts, and, for one that exists, its settings. */
function LocationForm({
  label,
  initial,
  questionsAvailable,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  label: string;
  initial: LocationValues;
  /** Whether the server has a key for the model provider, where it says. */
  questionsAvailable?: boolean;
  submitLabel: string;
  onSubmit(values: LocationValues): Promise<void>;
  onCancel?(): void;
}) {
  const id = useId();
  const [name, setName] = useState(initial.name);
  const [timeZone, setTimeZone] = useState(initial.timeZone);
  // Offered only for a Location that exists, whose setting the list gave.
  const [triesDrafts, setTriesDrafts] = useState(initial.triesDrafts);
  const [answersQuestions, setAnswersQuestions] = useState(initial.answersQuestions);
  const [houseGuidance, setHouseGuidance] = useState(initial.houseGuidance);
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitting(true);
    setError(undefined);
    try {
      await onSubmit({
        name,
        timeZone,
        ...(triesDrafts !== undefined && { triesDrafts }),
        ...(answersQuestions !== undefined && { answersQuestions }),
        ...(houseGuidance !== undefined && { houseGuidance }),
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Something went wrong");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form aria-label={label} className="grid gap-4" onSubmit={submit}>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="grid gap-2">
        <Label htmlFor={`${id}-name`}>Name</Label>
        <Input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} required />
      </div>
      <div className="grid gap-2">
        <Label htmlFor={`${id}-time-zone`}>Time zone</Label>
        <Input
          id={`${id}-time-zone`}
          list={TIME_ZONE_LIST}
          value={timeZone}
          onChange={(event) => setTimeZone(event.target.value)}
          placeholder="Europe/London"
          autoComplete="off"
          required
        />
      </div>
      {triesDrafts !== undefined && (
        <div className="flex items-center gap-2">
          <Switch id={`${id}-tries-drafts`} checked={triesDrafts} onCheckedChange={setTriesDrafts} />
          <Label htmlFor={`${id}-tries-drafts`}>Drafts may be tried here</Label>
          <InfoTip label="About trying Drafts">
            <p>
              A Machine here can follow a Draft of a Profile: the Draft&apos;s steps become what the Machine does next, and again each time the Draft is saved, so a Shot can be
              pulled on them before the Draft is published. Meant for a lab or a training bar, not a cafe in service. Turning it off ends the following of every Machine here.
            </p>
          </InfoTip>
        </div>
      )}
      {answersQuestions !== undefined && (
        <div className="flex items-center gap-2">
          {/* Disabled on a server with no key for the model provider, where it would switch nothing on: its info tip says why. */}
          <Switch id={`${id}-answers-questions`} checked={answersQuestions} onCheckedChange={setAnswersQuestions} disabled={questionsAvailable === false} />
          <Label htmlFor={`${id}-answers-questions`}>Questions are answered here via AI</Label>
          <InfoTip label="About answering Questions">
            <p>
              A barista can ask the built-in assistant a Question on the tablet of a Machine here. Switched on, each Question asked here is sent to Anthropic, the model
              provider, with what the built-in assistant reads to answer it: the Machine&apos;s state and Workflow, its Shots with their notes and barista names, this
              Location&apos;s Recipes and Bean Batches, and whatever else it looks up in the Library and the records, other Locations&apos; included. It only reads, and is
              given no account&apos;s name or email address.
            </p>
            {questionsAvailable === false && (
              <p>
                This server has no key for the model provider (ANTHROPIC_API_KEY), so this can&apos;t be changed: no Question is answered and no tablet offers Ask until
                whoever runs it sets one.
              </p>
            )}
          </InfoTip>
        </div>
      )}
      {houseGuidance !== undefined && (
        <div className="grid gap-2">
          <div className="flex items-center gap-2">
            <Label htmlFor={`${id}-house-guidance`}>House Guidance</Label>
            <InfoTip label="About House Guidance">
              <p>
                This Location&apos;s own text, added to every Question asked here after the built-in assistant&apos;s own instructions, such as &quot;We serve only light-roast
                specialty coffee; advice should favour higher extraction.&quot; The next Question asked here uses it as saved. Every account can read it.
              </p>
            </InfoTip>
          </div>
          <Textarea
            id={`${id}-house-guidance`}
            value={houseGuidance}
            onChange={(event) => setHouseGuidance(event.target.value)}
            maxLength={MAX_HOUSE_GUIDANCE_LENGTH}
            rows={5}
            aria-describedby={`${id}-house-guidance-length`}
          />
          <p id={`${id}-house-guidance-length`} className="text-sm text-muted-foreground">
            {houseGuidance.length} of {MAX_HOUSE_GUIDANCE_LENGTH} characters
          </p>
        </div>
      )}
      <div className="flex gap-2">
        <Button type="submit" disabled={submitting}>
          {submitLabel}
        </Button>
        {onCancel && (
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/** The browser's IANA time zone. A server in Docker or on fly.io runs in UTC, so its own is no guide. */
function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
}
