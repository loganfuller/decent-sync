import { ArchivedBanner, ArchivedWhen, ListBack } from "@/components/archived";
import { latestArchivedFirst } from "@/lib/archived";
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ListToolbar, OtherView, RestoreButton, useListView, useRestore } from "@/components/list-toolbar";
import { useMayChange } from "@/auth";
import { LibraryNav } from "@/components/bean-batches";
import { ItemHistoryCard, attributePairs } from "@/components/item-history";
import { Field, Fields } from "@/components/fields";
import { CardTitleWithInfo, PageTitleWithInfo } from "@/components/info-tip";
import { ItemShotsCard } from "@/components/item-shots";
import { ArchiveButton, BASKET_FIELDS, ContentForm, DeleteButton, NewEquipmentDialog, TOOL_FIELDS } from "@/components/library-forms";
import { formatTime, useLocations } from "@/components/machines";
import { ANY, NONE } from "@/components/record-lists";
import { OrNone } from "@/components/records";
import { ShownLocationsCard, shownAtText } from "@/components/shown-locations";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ApiError, api, type Equipment, type EquipmentSummary } from "@/lib/api";
import { LIBRARY_KINDS } from "@/lib/library-kinds";
import { ARCHIVED_VIEW, countText, listViews, matchToo } from "@/lib/list-views";
import { DETAILS_POLL_MS, usePolled } from "@/lib/use-polled";

// The Library's Baskets and Tools: DYE2's baskets and its equipment, which
// the management interface calls Tools. Each is one item at every Location,
// shown or hidden at each as a Profile is; the pages list and filter them,
// and each item's page edits it, shows it at Locations, and Archives it.

/** The kinds DYE2 keeps that are Library items. */
export type EquipmentKind = "basket" | "tool";

/** A Basket's or Tool's name as lists show it. */
function equipmentName(kind: EquipmentKind, item: Pick<EquipmentSummary, "name">): string {
  return item.name ?? `Unnamed ${LIBRARY_KINDS[kind].name}`;
}

/** The sizes DYE2 offers a basket, by its value. */
const SIZES = new Map((BASKET_FIELDS.find((field) => field.field === "size")?.choices ?? []).map(([value, label]) => [value, label]));

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/** A Basket's size, as DYE2 offers it. */
function sizeText(content: Record<string, unknown>): string | undefined {
  const size = text(content.size);
  return size === undefined ? undefined : (SIZES.get(size) ?? size);
}

/** A Basket's diameter, in millimetres. */
function diameterText(content: Record<string, unknown>): string | undefined {
  return typeof content.diameterMm === "number" && Number.isFinite(content.diameterMm) ? `${content.diameterMm} mm` : undefined;
}

/** A Tool's attributes as one line, such as "Needles: 8, Needle size: 0.3 mm". */
function attributesText(content: Record<string, unknown>): string | undefined {
  const pairs = attributePairs(content.custom) ?? [];
  return pairs.length === 0 ? undefined : pairs.map(({ key, value }) => `${key}: ${value}`).join(", ");
}

/** Whether a Basket or Tool matches the words searched for, in its name or details, ignoring case. */
function matches(kind: EquipmentKind, item: EquipmentSummary, search: string): boolean {
  const words = search.trim().toLowerCase();
  if (words === "") return true;
  const details = kind === "basket" ? [sizeText(item.content), diameterText(item.content), text(item.content.notes)] : [attributesText(item.content)];
  return [item.name, ...details].some((part) => part?.toLowerCase().includes(words));
}

/** The list's filter by a Location showing an item, or none, kept in the address beside its search and its view. */
const SHOWN_AT = "shownAt";

/**
 * The Library's Baskets or Tools, found by name or details and filtered by
 * a Location showing them, both kept in the address. It opens on those not
 * Archived, and lists the Archived ones in a view of their own, each
 * restored from its row (#738): they are shown nowhere, so that view has no
 * Shown at filter and applies none. Each joins the Library from a tablet,
 * or is created here.
 */
export function EquipmentList({ kind, title, description }: { kind: EquipmentKind; title: string; description: ReactNode }) {
  const mayChange = useMayChange();
  const { api: apiPath, pages } = LIBRARY_KINDS[kind];
  const plural = kind === "basket" ? "baskets" : "tools";
  const load = useCallback(async () => (await api<Record<string, EquipmentSummary[]>>("GET", apiPath))[plural] ?? [], [apiPath, plural]);
  const { data: items, error, reload } = usePolled(load, DETAILS_POLL_MS);
  const { locations, error: locationsError } = useLocations();
  const [params, setParams] = useSearchParams();
  const id = useId();
  const view = useListView(ARCHIVED_VIEW);
  const restoring = useRestore(reload);
  const one = LIBRARY_KINDS[kind].name;
  const shownAt = params.get(SHOWN_AT) ?? ANY;
  // What the view shown is narrowed by, which its count says: the words searched for, and in the current view a Location
  // too. The other view's matches answer the words alone, as an Archived item is shown at no Location.
  const filtered = view.search.trim() !== "" || (!view.second && shownAt !== ANY);

  function showAt(value: string) {
    const next = new URLSearchParams(params);
    if (value === ANY) next.delete(SHOWN_AT);
    else next.set(SHOWN_AT, value);
    setParams(next);
  }

  const views =
    items &&
    listViews(
      items,
      (item) => item.archived,
      (item) => matches(kind, item, view.search) && (item.archived || shownAt === ANY || (shownAt === NONE ? item.shownAt.length === 0 : item.shownAt.some((here) => here.location.id === shownAt))),
      view.second,
    );
  // The Archived view lists the latest Archived first, and those with no day last (#740).
  const shown = view.second ? latestArchivedFirst(views?.shown ?? []) : (views?.shown ?? []);

  return (
    <section className="grid gap-6">
      <div className="grid gap-1">
        <PageTitleWithInfo title={title}>
          <p>{description}</p>
        </PageTitleWithInfo>
        <LibraryNav />
        <ListToolbar
          label={title}
          action={mayChange && <NewEquipmentDialog kind={kind} />}
          find={`Find a ${one}`}
          placeholder={kind === "basket" ? "Name, size or notes" : "Name or attributes"}
          view={view}
          about={<>Archived {title} are shown nowhere and removed from every tablet's DYE2 list. They are kept so past Shots still name them.</>}
          counts={views?.counts}
          count={views && filtered ? countText(shown.length, views.of, one, title) : undefined}
          elsewhere={views && view.search.trim() !== "" && views.elsewhere > 0 ? (view.second ? matchToo(views.elsewhere, `current ${one}`, `current ${title}`) : matchToo(views.elsewhere, `Archived ${one}`, `Archived ${title}`)) : undefined}
        >
          {!view.second && (
            <div className="flex items-center gap-2">
              <Label htmlFor={`${id}-shown`} className="font-normal text-muted-foreground">
                Shown at
              </Label>
              <Select value={shownAt} onValueChange={showAt}>
                <SelectTrigger id={`${id}-shown`} className="w-48">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ANY}>Any Location</SelectItem>
                  <SelectItem value={NONE}>Nowhere</SelectItem>
                  {locations?.map((location) => (
                    <SelectItem key={location.id} value={location.id}>
                      {location.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </ListToolbar>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {locationsError && (
        <Alert variant="destructive">
          <AlertDescription>{locationsError}</AlertDescription>
        </Alert>
      )}
      {items?.length === 0 && (
        <p className="text-muted-foreground">
          No {title} yet. They join the Library as tablets at a Location save them in DYE2, or as they are created here.
        </p>
      )}
      {restoring.notice}
      {views && items.length > 0 && views.of === 0 && <p className="text-muted-foreground">{view.second ? `No ${one} is Archived.` : <>Every {one} is <OtherView view={view}>Archived</OtherView>.</>}</p>}
      {shown.length > 0 && (
        <div className="min-w-0 rounded-lg border">
          <Table aria-label={view.second ? `Archived ${title}` : title}>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                {kind === "basket" ? (
                  <>
                    <TableHead>Size</TableHead>
                    {!view.second && <TableHead>Diameter</TableHead>}
                  </>
                ) : (
                  <TableHead>Attributes</TableHead>
                )}
                {!view.second && (
                  <>
                    <TableHead>Shown at</TableHead>
                    <TableHead>Created at</TableHead>
                  </>
                )}
                {view.second && <TableHead className="max-sm:hidden">Archived</TableHead>}
                {view.second && mayChange && (
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((item) => (
                <TableRow key={item.id}>
                  <TableCell className="font-medium">
                    <Link to={`${pages}/${item.id}`} className="underline-offset-4 hover:underline">
                      {equipmentName(kind, item)}
                    </Link>
                    {view.second && (
                      <div className="sm:hidden">
                        <ArchivedWhen item={item} inline />
                      </div>
                    )}
                  </TableCell>
                  {kind === "basket" ? (
                    <>
                      <TableCell>
                        <OrNone>{sizeText(item.content)}</OrNone>
                      </TableCell>
                      {!view.second && (
                        <TableCell>
                          <OrNone>{diameterText(item.content)}</OrNone>
                        </TableCell>
                      )}
                    </>
                  ) : (
                    <TableCell>
                      <OrNone>{attributesText(item.content)}</OrNone>
                    </TableCell>
                  )}
                  {!view.second && (
                    <>
                      <TableCell>{shownAtText(item)}</TableCell>
                      <TableCell>
                        <OrNone>{item.createdLocation?.name}</OrNone>
                      </TableCell>
                    </>
                  )}
                  {view.second && (
                    <TableCell className="max-sm:hidden">
                      <ArchivedWhen item={item} />
                    </TableCell>
                  )}
                  {view.second && mayChange && (
                    <TableCell className="text-right">
                      <RestoreButton restoring={restoring} path={`${apiPath}/${item.id}`} name={equipmentName(kind, item)} />
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}

/**
 * One Basket or Tool: its content, edited here by an Admin or Staff
 * anywhere; the Locations showing it, each changed by an Admin or Staff
 * working there; and its history.
 */
export function EquipmentDetails({ kind, id }: { kind: EquipmentKind; id: string }) {
  const mayChange = useMayChange();
  const { name, api: apiPath, pages } = LIBRARY_KINDS[kind];
  const [item, setItem] = useState<Equipment>();
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string>();
  // A change here changes the item, so it is loaded again, with its history.
  const [changes, setChanges] = useState(0);
  const [editing, setEditing] = useState(false);
  const changed = () => setChanges((count) => count + 1);
  const path = `${apiPath}/${encodeURIComponent(id)}`;

  useEffect(() => {
    let current = true;
    api<Record<string, Equipment>>("GET", path).then(
      (loaded) => current && setItem(loaded[kind]),
      (caught: unknown) => {
        if (!current) return;
        if (caught instanceof ApiError && caught.status === 404) setNotFound(true);
        else setError(caught instanceof Error ? caught.message : `The ${name} could not be loaded`);
      },
    );
    return () => {
      current = false;
    };
  }, [kind, name, path, changes]);

  const back = <ListBack kind={kind} archived={item?.archived} />;
  if (notFound) {
    return (
      <section className="grid gap-4">
        {back}
        <p role="alert">There is no such {name}.</p>
      </section>
    );
  }
  if (!item) {
    return (
      <section className="grid gap-4">
        {back}
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}
      </section>
    );
  }

  const title = equipmentName(kind, item);
  return (
    <section className="grid gap-6">
      {back}
      <div className="grid gap-1">
        <h1 className="text-2xl font-semibold">{title}</h1>
        <p className="text-muted-foreground">{item.archived || item.shownAt.length === 0 ? "Shown nowhere" : `Shown at ${shownAtText(item)}`}</p>
      </div>
      <ArchivedBanner kind={kind} item={item} path={path} mayRestore={mayChange} onDone={changed} />
      {mayChange && (
        <div className="flex flex-wrap items-start gap-2">
          <ArchiveButton path={path} name={title} archived={item.archived} effect="removed from every tablet's DYE2 list" naming={{ recipes: item.recipes, kind }} onDone={changed} />
          <DeleteButton path={path} name={title} back={pages} deletable={`a ${name} no Shot or Recipe names`} />
        </div>
      )}


      <ShownLocationsCard
        item={item}
        path={path}
        description="Where it is shown. Showing it at a Location writes it to the DYE2 list of each tablet there; hiding it there archives a Basket on those lists, or removes a Tool, which DYE2 cannot archive, and changes no other Location."
        onChanged={changed}
      />

      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitleWithInfo title={name}>
              <p>As it was created, with the edits made since, on tablets or here, which reach every tablet that holds it.</p>
            </CardTitleWithInfo>
          </CardHeader>
          <CardContent className="grid gap-4">
            {/* Closed if the account may no longer save it, as when an Admin made it a Viewer meanwhile. */}
            {editing && mayChange ? (
              <ContentForm
                label={`Edit the ${name}`}
                fields={kind === "basket" ? BASKET_FIELDS : TOOL_FIELDS}
                content={item.content}
                path={path}
                onCancel={() => setEditing(false)}
                onSaved={() => {
                  setEditing(false);
                  changed();
                }}
              />
            ) : (
              <>
                <Fields label={name}>
                  <Field term="Name">
                    <OrNone>{item.name ?? undefined}</OrNone>
                  </Field>
                  {kind === "basket" ? (
                    <>
                      <Field term="Size">
                        <OrNone>{sizeText(item.content)}</OrNone>
                      </Field>
                      <Field term="Diameter">
                        <OrNone>{diameterText(item.content)}</OrNone>
                      </Field>
                      <Field term="Notes">
                        <OrNone>{text(item.content.notes)}</OrNone>
                      </Field>
                    </>
                  ) : (
                    <Field term="Attributes">
                      <Attributes content={item.content} />
                    </Field>
                  )}
                </Fields>
                {mayChange && (
                  <div>
                    <Button variant="outline" aria-label={`Edit the ${name}`} onClick={() => setEditing(true)}>
                      Edit
                    </Button>
                  </div>
                )}
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>
              <h2>In the Library</h2>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Fields label="In the Library">
              <Field term="Created at">
                <OrNone>{item.createdLocation?.name}</OrNone>
              </Field>
              <Field term="Joined">{formatTime(item.createdAt)}</Field>
            </Fields>
          </CardContent>
        </Card>
      </div>

      {kind === "basket" && <ItemShotsCard kind="basket" id={id} />}

      <ItemHistoryCard key={changes} kind={kind} id={id} />
    </section>
  );
}

/** A Tool's attributes, each name with its value. */
function Attributes({ content }: { content: Record<string, unknown> }) {
  const pairs = attributePairs(content.custom) ?? [];
  if (pairs.length === 0) return <OrNone>{undefined}</OrNone>;
  return (
    <Table aria-label="Attributes">
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Value</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {pairs.map((pair, index) => (
          <TableRow key={index}>
            <TableCell className="font-medium">{pair.key}</TableCell>
            <TableCell>{pair.value}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
