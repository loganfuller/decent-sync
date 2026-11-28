import { type Profile as ProfileDefinition, type ProfileTextField, profileTextOf } from "@decent-sync/protocol";
import { type FormEvent, type ReactNode, useEffect, useId, useState } from "react";
import { Link } from "react-router";
import { textFieldsText } from "@/components/drafts";
import { InfoTip } from "@/components/info-tip";
import { FormError, failure, useMayChangeAt } from "@/components/library-forms";
import { useLocations } from "@/components/machines";
import { profilePath, profileTitle } from "@/components/profiles";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { type Draft, type DraftOver, type Profile, type ProfileSummary, type Published, type RecipeOnProfile, api } from "@/lib/api";
import { differences } from "@/lib/profile-words";
import { definitionOf } from "@/pages/ProfilePage";

// The dialogs that change a Profile's current version (ADR-0038, #736): one
// that publishes a Draft, or returns a Profile to an earlier version, and
// one that attaches a Profile to another. Each is one confirmation, which
// asks for nothing and lists what is about to change: the Locations showing
// the Profile, the Recipes that follow with the Machines that have each
// loaded now, and what changed from the current version. A Draft that fell
// behind, started from a version that is no longer current, is told so, and
// publishes on top all the same. Staff who don't work at every Location
// showing the Profile are told which stop them. A Draft with the steps of
// its Profile's current version edits the Profile's title, author and notes
// instead (#667): the dialog says which, before and after. A separate
// Profile, and a new one, still choose the Locations they are shown at.

/** What the dialog publishes: a Draft, as it stands now, or a return to an earlier version of a Profile. */
export type PublishTarget =
  | {
      kind: "draft";
      draft: Draft;
      /** The Draft's profile as the page has it now, which it has saved. */
      profile: ProfileDefinition;
      /** What publishing it edits of its Profile, where its steps are the current version's (`textEditOf` in protocol/); null otherwise. */
      editsText: ProfileTextField[] | null;
      /** The Draft's count of saves as the page has saved it. */
      saves(): number;
    }
  | {
      kind: "return";
      /** The earlier version returned to. */
      to: { id: string; name: string };
      /** The Profile, at its current version, whose page this is. */
      from: Profile;
    };

/** The Draft's source while the Library has it, which it reads with a bundled of null once deleted. */
function sourceOf(draft: Draft): string | null {
  return draft.startedFrom && draft.startedFrom.bundled !== null ? draft.startedFrom.id : null;
}

/**
 * What a Draft target edits of its Profile, where it changes some of its
 * title, author and notes and nothing else; null otherwise. `read` is what
 * the server answered as the dialog opened, where it has, as the Profile may
 * have gained a version since the page read it, so the Draft's steps are no
 * longer the current version's; a server of the release before answers
 * none, and the page's is taken.
 */
function editedText(target: PublishTarget, read: ProfileTextField[] | null | undefined): ProfileTextField[] | null {
  if (target.kind !== "draft") return null;
  const edits = read === undefined ? target.editsText : read;
  return edits && edits.length > 0 ? edits : null;
}

/**
 * The version a target takes the place of everywhere, if any: its Profile's
 * current version, for a new version, which a server of the release before
 * names only as the one it was started from, or for a return; none for a
 * separate Profile.
 */
function currentId(target: PublishTarget, over: DraftOver | null | undefined): string | null {
  // The page's version may have been replaced since it was read: the Profile's own id names its current version as the dialog opens.
  if (target.kind === "return") return target.from.profileId ?? target.from.id;
  if (target.draft.publishesAs !== "version") return null;
  return over?.current.id ?? sourceOf(target.draft);
}

const TEXT_FIELD_NAMES: Record<ProfileTextField, string> = { title: "Title", author: "Author", notes: "Notes" };

const versionText = (version: { number: number | null } | null | undefined, otherwise: string) => (version?.number != null ? `Version ${version.number}` : otherwise);

/** What a change of a Profile's current version reaches, read as the dialog opens. */
interface Reach {
  /** The Profile at its current version, with where it is shown. */
  current: Profile;
  /** The Recipes on it, not Archived, each with the Machines that have it loaded now. */
  recipes: RecipeOnProfile[];
}

async function readReach(id: string): Promise<Reach> {
  const path = `/profiles/${encodeURIComponent(id)}`;
  const [{ profile }, { recipes }] = await Promise.all([api<{ profile: Profile }>("GET", path), api<{ recipes: RecipeOnProfile[] }>("GET", `${path}/recipes`)]);
  return { current: profile, recipes };
}

const shownAt = (profile: Profile) => profile.locations.filter((here) => here.shown).map((here) => here.location);

export function PublishDialog({
  target,
  label,
  ariaLabel,
  disabled,
  onPublished,
}: {
  target: PublishTarget;
  label: string;
  ariaLabel?: string;
  disabled?: boolean;
  onPublished(published: Published): void;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const mayChangeAt = useMayChangeAt();
  const { locations, error: locationsError } = useLocations();
  // The Draft as read again when the dialog opens: its Profile may have gained a version since the page read it.
  const [over, setOver] = useState<DraftOver | null>();
  const [editsRead, setEditsRead] = useState<ProfileTextField[] | null>();
  const textEdit = editedText(target, over === undefined ? undefined : editsRead);
  const [reach, setReach] = useState<Reach | null>();
  const [to, setTo] = useState<ProfileDefinition | null>();
  // For a separate Profile, which replaces none, the one it started from, to say what changed.
  const [startedFrom, setStartedFrom] = useState<Profile | null>(null);
  const [chosenLocations, setChosenLocations] = useState<Set<string>>(new Set());
  const [publishing, setPublishing] = useState(false);
  const [error, setError] = useState<string>();
  const [loadError, setLoadError] = useState<string>();

  const draftId = target.kind === "draft" ? target.draft.id : undefined;
  const returnTo = target.kind === "return" ? target.to.id : undefined;
  const pageOver = target.kind === "draft" ? target.draft.over : undefined;
  const replaces = currentId(target, over === undefined ? pageOver : over);
  const comparedTo = target.kind === "draft" && !replaces ? sourceOf(target.draft) : null;

  useEffect(() => {
    if (!open || !draftId) return;
    let current = true;
    api<{ draft: Draft }>("GET", `/drafts/${encodeURIComponent(draftId)}`).then(
      ({ draft }) => {
        if (!current) return;
        setEditsRead(draft.editsText);
        setOver(draft.over ?? null);
      },
      (caught: unknown) => current && setLoadError(failure(caught, "The Draft could not be read again")),
    );
    return () => {
      current = false;
    };
  }, [open, draftId]);

  const overRead = target.kind === "return" || over !== undefined;
  useEffect(() => {
    if (!open || !overRead) return;
    let current = true;
    if (replaces) readReach(replaces).then((read) => current && setReach(read), (caught: unknown) => current && setLoadError(failure(caught, "What it replaces could not be loaded")));
    else setReach(null);
    // Only to compare: a source since Archived or gone leaves nothing to compare, and publishing is not held up for it.
    if (comparedTo) api<{ profile: Profile }>("GET", `/profiles/${encodeURIComponent(comparedTo)}`).then(({ profile }) => current && setStartedFrom(profile), () => undefined);
    if (returnTo)
      api<{ profile: Profile }>("GET", `/profiles/${encodeURIComponent(returnTo)}`).then(
        ({ profile }) => current && setTo(definitionOf(profile)),
        (caught: unknown) => current && setLoadError(failure(caught, "The version returned to could not be loaded")),
      );
    return () => {
      current = false;
    };
  }, [open, overRead, replaces, returnTo, comparedTo]);

  const reset = () => {
    setOver(undefined);
    setEditsRead(undefined);
    setReach(undefined);
    setTo(undefined);
    setStartedFrom(null);
    setChosenLocations(new Set());
    setError(undefined);
    setLoadError(undefined);
  };

  const everywhere = replaces !== null && !textEdit;
  const after = target.kind === "draft" ? target.profile : to;
  const comparedWith = reach?.current ?? startedFrom;
  const before = comparedWith ? definitionOf(comparedWith) : null;
  const changes = before && after ? differences(before, after) : null;
  // The title, author and notes the Draft changes, before and after: the Profile's as the dialog read it, and the Draft's.
  const textFields = target.kind === "draft" ? (textEdit ?? (everywhere ? (over?.changesText ?? []) : [])) : [];
  const textChanges: [string, string, string][] | null =
    textFields.length > 0 && comparedWith && target.kind === "draft"
      ? textFields.map((field) => {
          const was = profileTextOf(comparedWith.content.profile)[field];
          const now = profileTextOf(target.profile)[field];
          return [TEXT_FIELD_NAMES[field], was.trim() || "None", now.trim() || "None"];
        })
      : null;
  const offered = (locations ?? []).filter((location) => mayChangeAt(location.id));
  const name = (profile: { title: string | null } | null | undefined) => (profile ? profileTitle(profile) : "The Profile");
  const showing = reach ? shownAt(reach.current) : [];
  const elsewhere = everywhere ? showing.filter((location) => !mayChangeAt(location.id)) : [];

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!everywhere && !textEdit && chosenLocations.size === 0) return setError("Choose at least one Location to show it at");
    setError(undefined);
    setPublishing(true);
    // A new version and a return reach every Location showing the Profile and every Recipe on it, whatever is named: a
    // server of the release before, as during a deploy (ADR-0025), is told all of them, and this release's ignores them.
    const where = everywhere ? { locations: showing.map((location) => location.id), recipes: (reach?.recipes ?? []).map(({ recipe }) => recipe.id) } : { locations: [...chosenLocations], recipes: [] };
    try {
      const { published } =
        target.kind === "draft"
          ? await api<{ published: Published }>("POST", `/drafts/${encodeURIComponent(target.draft.id)}/publish`, { ...(textEdit ? { locations: [], recipes: [] } : where), saves: target.saves() })
          : await api<{ published: Published }>("POST", `/profiles/${encodeURIComponent(target.to.id)}/return`, { from: target.from.id, ...where });
      setOpen(false);
      reset();
      onPublished(published);
    } catch (caught) {
      setError(failure(caught, target.kind === "draft" ? "The Draft could not be published" : "The version could not be returned to"));
    } finally {
      setPublishing(false);
    }
  }

  const title = target.kind === "draft" ? "Publish the Draft" : `Return to ${target.to.name}`;
  const from = target.kind === "draft" ? (target.draft.startedFrom?.title ?? "the Profile it started from") : "";
  // What it does, in a sentence, and the rest, in a tooltip beside it.
  const [description, more]: [ReactNode, ReactNode] =
    target.kind === "return"
      ? [
          `${target.to.name} becomes ${name(target.from)}'s current version again, at every Location showing it and for every Recipe on it.`,
          <>
            <p>Only its steps come back: the title, author and notes stay as they are.</p>
            <p>Nothing new is created, and the later versions stay in the history.</p>
          </>,
        ]
      : textEdit && target.draft.startedFrom
        ? [
            `Edits ${from}'s ${textFieldsText(textEdit)}, as its page does.`,
            <>
              <p>Its steps are the Profile&apos;s, so no version is created, and where it is shown, its Recipes and its versions stay as they are.</p>
              <p>Tablets that hold it get the change, whether or not they are online now.</p>
            </>,
          ]
        : everywhere && over?.returnsTo
          ? [
              `Its steps are those of ${versionText(over.returnsTo, "an earlier version")} of ${from}, so publishing returns the Profile to ${versionText(over.returnsTo, "that version")}.`,
              <p>It becomes the current version again at every Location showing the Profile and for every Recipe on it, and no version is created.</p>,
            ]
          : everywhere
            ? [
                `As the next version of ${from}, which takes the current one's place at every Location showing it, with every Recipe on it.`,
                <>
                  <p>It keeps the Profile&apos;s title, author and notes but those you changed.</p>
                  <p>Tablets get it as they get any Profile, whether or not they are online now.</p>
                </>,
              ]
            : ["As a separate Profile, shown at the Locations you choose.", <p>Tablets there get it as they get any Profile, whether or not they are online now.</p>];
  // Publishing a Draft says what changed; a return, what is about to change.
  const changesHeading = target.kind === "return" ? "What changes" : everywhere ? "What changed from the current version" : "What changed";
  const loading = !overRead || reach === undefined || (target.kind === "return" && to === undefined) || locations === undefined;
  const behind = everywhere && target.kind === "draft" && over?.behind ? over : null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant={target.kind === "draft" ? "default" : "outline"} size={target.kind === "draft" ? "default" : "sm"} disabled={disabled} aria-label={ariaLabel}>
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent className={DIALOG} onOpenAutoFocus={focusDialog}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {description} <InfoTip label={target.kind === "draft" ? "About publishing it" : "About returning to it"}>{more}</InfoTip>
          </DialogDescription>
        </DialogHeader>
        <form className={FORM} onSubmit={(event) => void submit(event)} aria-label={title}>
          <div className={BODY}>
            {(error ?? loadError ?? locationsError) && <FormError error={error ?? loadError ?? locationsError} />}
            {!loading && <ElsewhereAlert elsewhere={elsewhere} />}
            {loading && !loadError && <p className="text-sm text-muted-foreground">Loading…</p>}

            {behind && (
              <Alert role="status">
                <AlertDescription>
                  <p>
                    This Draft was started from {versionText(behind.startedFrom, "an earlier version")}, and the Profile is now at{" "}
                    <Link to={profilePath(behind.current.id)} className="font-semibold underline underline-offset-4" target="_blank">
                      {versionText(behind.current, "a newer version")}
                    </Link>
                    .{" "}
                    {textEdit
                      ? `Publishing edits the Profile's ${textFieldsText(textEdit)} all the same.`
                      : `Publishing makes this Draft the next version on top of it all the same: what changed, below, is from ${versionText(behind.current, "that version")}, which stays in the history and can be returned to.`}
                  </p>
                </AlertDescription>
              </Alert>
            )}

            {textChanges && (
              <section className="grid gap-2" aria-label={textEdit ? "What changed" : "Title, author and notes"}>
                <h3 className="text-sm font-semibold">{textEdit ? "What changed" : "Title, author and notes"}</h3>
                <ChangesTable caption="Title, author and notes" before={name(comparedWith)} after="This Draft" rows={textChanges} />
              </section>
            )}

            {changes && !textEdit && (
              <section className="grid gap-2" aria-label={changesHeading}>
                <h3 className="text-sm font-semibold">{changesHeading}</h3>
                {changes.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Nothing in its steps or what it states once.</p>
                ) : (
                  <ChangesTable
                    caption={changesHeading}
                    before={target.kind === "return" ? "Now" : everywhere ? "The current version" : name(comparedWith)}
                    after={target.kind === "draft" ? "This Draft" : `After (${target.to.name})`}
                    rows={changes}
                  />
                )}
              </section>
            )}

            {!loading && everywhere && reach && <ReachLists showing={showing} recipes={reach.recipes} elsewhere={elsewhere} />}

            {!loading && !everywhere && !textEdit && (
              <fieldset className="grid gap-2">
                <legend className="mb-2 text-sm font-semibold">Show it at</legend>
                {offered.length === 0 && <p className="text-sm text-muted-foreground">There is no Location you may publish to.</p>}
                {offered.map((location) => {
                  const inputId = `${id}-location-${location.id}`;
                  return (
                    <div key={location.id} className="flex items-center gap-2 rounded-md border p-3">
                      <Checkbox
                        id={inputId}
                        checked={chosenLocations.has(location.id)}
                        onCheckedChange={(checked) =>
                          setChosenLocations((was) => {
                            const next = new Set(was);
                            if (checked === true) next.add(location.id);
                            else next.delete(location.id);
                            return next;
                          })
                        }
                      />
                      <Label htmlFor={inputId}>{location.name}</Label>
                    </div>
                  );
                })}
              </fieldset>
            )}

          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={publishing || loading || elsewhere.length > 0 || (!everywhere && !textEdit && chosenLocations.size === 0)}>
              {target.kind === "draft" ? "Publish" : "Return to this version"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** What stops Staff: the Locations showing the Profile that they don't work at, if any. */
function ElsewhereAlert({ elsewhere }: { elsewhere: { id: string; name: string }[] }) {
  if (elsewhere.length === 0) return null;
  return (
    <Alert variant="destructive" role="alert">
      <AlertDescription>
        {`This reaches every Location showing the Profile, and you don't work at ${elsewhere.map((location) => location.name).join(", ")}. Ask an Admin, or Staff who work at each of them.`}
      </AlertDescription>
    </Alert>
  );
}

/**
 * What a change of a Profile's current version reaches: the Locations
 * showing the Profile, those the account doesn't work at (`elsewhere`)
 * marked, and the Recipes that follow, each with the Machines that have it
 * loaded now, which take the new steps.
 */
function ReachLists({ showing, recipes, elsewhere }: { showing: { id: string; name: string }[]; recipes: RecipeOnProfile[]; elsewhere: { id: string; name: string }[] }) {
  const notYours = new Set(elsewhere.map((location) => location.id));
  return (
    <>
      <section className="grid gap-2" aria-label="Locations showing it">
        <h3 className="text-sm font-semibold">Locations showing it</h3>
        {showing.length === 0 ? (
          <p className="text-sm text-muted-foreground">None. It becomes the current version, and tablets get it once a Location shows the Profile.</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5" aria-label="Locations showing it">
            {showing.map((location) => (
              <li key={location.id}>
                <Badge variant={notYours.has(location.id) ? "destructive" : "outline"}>
                  {location.name}
                  {notYours.has(location.id) && <span className="font-normal">· not yours</span>}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="grid gap-2" aria-label="Recipes that follow">
        <h3 className="text-sm font-semibold">Recipes that follow</h3>
        {recipes.length === 0 ? (
          <p className="text-sm text-muted-foreground">No Recipe names the Profile.</p>
        ) : (
          <ul className="divide-y rounded-md border text-sm" aria-label="Recipes that follow">
            {recipes.map(({ recipe, loadedOn }) => (
              <li key={recipe.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-3 py-2">
                <span className="font-medium">{recipe.name ?? "Unnamed"}</span>
                <span className="text-muted-foreground">{[recipe.location?.name, recipe.slot !== null ? `slot ${recipe.slot}` : null].filter(Boolean).join(", ")}</span>
                {loadedOn.length > 0 && (
                  <span className="basis-full">{`Loaded now on ${loadedOn.map((machine) => machine.name).join(", ")}, which ${loadedOn.length === 1 ? "takes" : "take"} the new steps`}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

/**
 * Attaches a Profile to another by hand (ADR-0038, #736), as for a record
 * the server took as a separate Profile that is really the newest version
 * of another: one confirmation, which chooses that Profile and lists what
 * will change: the Locations showing either, the Recipes of both, and the
 * Machines that have those loaded now.
 */
export function AttachDialog({
  profile,
  open,
  onOpenChange,
  onAttached,
}: {
  profile: Profile;
  /** Whether it is open, as the page's menu opens it. */
  open: boolean;
  onOpenChange(open: boolean): void;
  onAttached(published: Published): void;
}) {
  const id = useId();
  const mayChangeAt = useMayChangeAt();
  const [others, setOthers] = useState<ProfileSummary[]>();
  const [toId, setToId] = useState("");
  // The Profile attached, as read again when the dialog opens: it may have gained a version, or changed where it is shown, since the page read it.
  const [own, setOwn] = useState<Reach>();
  const [reach, setReach] = useState<Reach>();
  const [attaching, setAttaching] = useState(false);
  const [error, setError] = useState<string>();
  const ownId = profile.profileId ?? profile.id;

  useEffect(() => {
    if (!open) return;
    let current = true;
    const failed = (caught: unknown) => current && setError(failure(caught, "The Profiles could not be loaded"));
    api<{ profiles: ProfileSummary[] }>("GET", "/profiles").then(
      ({ profiles }) => current && setOthers(profiles.filter((other) => !other.bundled && !other.archived && (other.profileId ?? other.id) !== ownId)),
      failed,
    );
    readReach(ownId).then((read) => current && setOwn(read), failed);
    return () => {
      current = false;
    };
  }, [open, ownId]);

  useEffect(() => {
    if (!open || toId === "") return;
    let current = true;
    setReach(undefined);
    readReach(toId).then((read) => current && setReach(read), (caught: unknown) => current && setError(failure(caught, "That Profile could not be loaded")));
    return () => {
      current = false;
    };
  }, [open, toId]);

  const reset = () => {
    setOthers(undefined);
    setToId("");
    setOwn(undefined);
    setReach(undefined);
    setError(undefined);
  };

  const places = new Map([...(own ? shownAt(own.current) : []), ...(reach ? shownAt(reach.current) : [])].map((location) => [location.id, location]));
  const showing = [...places.values()].sort((a, b) => a.name.localeCompare(b.name));
  const elsewhere = showing.filter((location) => !mayChangeAt(location.id));
  const target = reach && name(reach.current);
  const before = reach ? definitionOf(reach.current) : null;
  const after = own ? definitionOf(own.current) : null;
  const changes = before && after ? differences(before, after) : null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!reach) return;
    setError(undefined);
    setAttaching(true);
    try {
      const { published } = await api<{ published: Published }>("POST", `/profiles/${encodeURIComponent(ownId)}/attach`, { to: reach.current.profileId ?? reach.current.id });
      onOpenChange(false);
      reset();
      onAttached(published);
    } catch (caught) {
      setError(failure(caught, "The Profile could not be attached"));
    } finally {
      setAttaching(false);
    }
  }

  const title = `Attach ${profileTitle(profile)} to another Profile`;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) reset();
      }}
    >
      <DialogContent className={DIALOG} onOpenAutoFocus={focusDialog}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Makes this Profile the newest version of another. Nothing is lost, and the version before stays one return away.</DialogDescription>
        </DialogHeader>
        <form className={FORM} onSubmit={(event) => void submit(event)} aria-label={title}>
          <div className={BODY}>
            {error && <FormError error={error} />}
            {reach && own && <ElsewhereAlert elsewhere={elsewhere} />}
            <div className="grid gap-2">
              <div className="flex items-center gap-1.5">
                <Label htmlFor={`${id}-to`}>Attach it to</Label>
                <InfoTip label="About attaching">
                  <p>For a Profile that is really the newest version of another, as a save on a tablet the server could not place.</p>
                  <p>
                    Its current version becomes that Profile&apos;s current version, its other versions join that Profile&apos;s history, the Recipes of both are on it, and this
                    Profile&apos;s own row is gone.
                  </p>
                  <p>The Profile it is attached to keeps its address, title, author and notes.</p>
                </InfoTip>
              </div>
              <Select value={toId} onValueChange={setToId}>
                <SelectTrigger id={`${id}-to`} className="w-full">
                  <SelectValue placeholder={others === undefined ? "Loading…" : others.length === 0 ? "There is no other Profile" : "Choose the Profile it belongs to"} />
                </SelectTrigger>
                <SelectContent>
                  {(others ?? []).map((other) => (
                    <SelectItem key={other.id} value={other.id}>
                      {profileTitle(other)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {toId !== "" && !reach && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
            {reach && own && (
              <>
                <p className="text-sm">
                  {`${profileTitle(profile)}'s steps become the current version of ${target}, under ${target}'s title, author and notes.`}
                </p>
                {changes && (
                  <section className="grid gap-2" aria-label="What changed">
                    <h3 className="text-sm font-semibold">What changes from {target}&apos;s current version</h3>
                    {changes.length === 0 ? (
                      <p className="text-sm text-muted-foreground">Nothing in its steps or what it states once.</p>
                    ) : (
                      <ChangesTable caption="What changed" before={`${target} now`} after={profileTitle(profile)} rows={changes} />
                    )}
                  </section>
                )}
                <ReachLists showing={showing} recipes={[...reach.recipes, ...own.recipes]} elsewhere={elsewhere} />
              </>
            )}

          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={attaching || !reach || !own || elsewhere.length > 0}>
              Attach
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const name = (profile: { title: string | null }) => profileTitle(profile);

/** Rows of what differs between two profiles, before and after. */
function ChangesTable({ caption, before, after, rows }: { caption: string; before: string; after: string; rows: [string, string, string][] }) {
  return (
    <Table>
      <caption className="sr-only">{caption}</caption>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead scope="col" className="w-0" />
          <TableHead scope="col">{before}</TableHead>
          <TableHead scope="col">{after}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map(([what, was, now]) => (
          <TableRow key={what} className="align-top hover:bg-transparent">
            <TableHead scope="row" className="h-auto py-2 align-top font-normal text-muted-foreground">
              {what}
            </TableHead>
            <TableCell className="align-top whitespace-pre-line">{was}</TableCell>
            <TableCell className="align-top whitespace-pre-line">{now}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

// The dialogs' layout: their header and footer stay put as what is between them scrolls, so the button is never below the fold.
const DIALOG = "grid max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-2xl";
const FORM = "grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)_auto] gap-4";
const BODY = "-mx-4 grid min-w-0 content-start gap-5 overflow-y-auto px-4";

/**
 * Focuses the dialog itself as it opens, rather than the first button in it,
 * which is a tooltip's: focused, it would open over the dialog's title.
 */
function focusDialog(event: Event) {
  event.preventDefault();
  (event.currentTarget as HTMLElement | null)?.focus();
}
