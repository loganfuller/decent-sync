import { useCallback } from "react";
import { Link } from "react-router";
import { useMayChange } from "@/auth";
import { LibraryNav } from "@/components/bean-batches";
import { PageTitleWithInfo } from "@/components/info-tip";
import { useMayChangeAt } from "@/components/library-forms";
import { ListToolbar, OtherView, RestoreButton, useListView, useRestore } from "@/components/list-toolbar";
import { NewRecipeDialog, RecipesTable, recipeName } from "@/components/recipes";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { api, type Location, type Recipe } from "@/lib/api";
import { latestArchivedFirst } from "@/lib/archived";
import { ARCHIVED_VIEW, foundText, listViews, matchToo, wordsMatch } from "@/lib/list-views";
import { DETAILS_POLL_MS, usePolled } from "@/lib/use-polled";

/**
 * The Library's Recipes (#547): every Location's, a table for each
 * Location, in Recipe Slot order with those in no slot after, each with its
 * Reference Shot's duration, found by name, Bean or Profile. It opens on
 * those not Archived, and lists the Archived ones in a view of their own,
 * under the Locations that have one, each restored from its row by whoever
 * changes Recipes at its Location (#738). New Recipe creates one at a
 * Location chosen, as its Location's page does.
 */
export function RecipesPage() {
  const mayChange = useMayChange();
  const mayChangeAt = useMayChangeAt();
  const view = useListView(ARCHIVED_VIEW);
  const load = useCallback(async () => {
    const { locations } = await api<{ locations: Location[] }>("GET", "/locations");
    // A Location's list comes in Recipe Slot order, those in no slot after, by name.
    return Promise.all(locations.map(async (location) => ({ location, recipes: (await api<{ recipes: Recipe[] }>("GET", `/locations/${encodeURIComponent(location.id)}/recipes`)).recipes })));
  }, []);
  const { data, error, reload } = usePolled(load, DETAILS_POLL_MS);
  const restoring = useRestore(reload);
  const searched = view.search.trim() !== "";
  const matches = (recipe: Recipe) => wordsMatch([recipe.name, recipe.uses.bean?.name, recipe.uses.profile?.title], view.search);
  // The Archived view lists the latest Archived first (#740).
  const ordered = (recipes: Recipe[]) => (view.second ? latestArchivedFirst(recipes) : recipes);
  // Every Location's together, for the counts, and each Location's own, for its table.
  const views = data && listViews(data.flatMap(({ recipes }) => recipes), (recipe) => recipe.archived, matches, view.second);
  const places = (data ?? []).map(({ location, recipes }) => ({ location, recipes, shown: ordered(listViews(recipes, (recipe) => recipe.archived, matches, view.second).shown) }));
  // The Archived view has only the Locations with an Archived Recipe, and a search only those with a match.
  const listed = places.filter(({ recipes, shown }) => (searched ? shown.length > 0 : !view.second || recipes.some((recipe) => recipe.archived)));

  return (
    // One column no wider than the page, so a wide table scrolls rather than widening it.
    <section className="grid grid-cols-1 gap-6">
      <div className="grid gap-1">
        <PageTitleWithInfo title="Recipes">
          <p>
            Every Location's Recipes: its Recipe Slots, 1 to 9, shared by its Machines, then the Recipes kept there in no slot. A Recipe belongs to
            one Location, and is created here, on that Location's page, or on a tablet there.
          </p>
          <p>
            A Reference Shot is the one Shot chosen to show how a Recipe's Shots should go: its duration opens it, and "No reference" opens the
            Recipe's rated Shots, to choose one from.
          </p>
        </PageTitleWithInfo>
        <LibraryNav />
        <ListToolbar
          label="Recipes"
          action={mayChange && <NewRecipeDialog places={data} />}
          find="Find a Recipe"
          placeholder="Name, Bean or Profile"
          view={view}
          about={<>Archived Recipes are offered nowhere, removed from every tablet's DYE2 recipes and in no slot. They are kept so past Shots still name them.</>}
          counts={views?.counts}
          count={views && foundText(view.search, views.shown.length, views.of, "Recipe", "Recipes")}
          elsewhere={views && searched && views.elsewhere > 0 ? (view.second ? matchToo(views.elsewhere, "current Recipe", "current Recipes") : matchToo(views.elsewhere, "Archived Recipe", "Archived Recipes")) : undefined}
        />
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {restoring.notice}
      {data?.length === 0 && <p className="text-muted-foreground">No Locations yet. A Recipe belongs to a Location.</p>}
      {views && view.second && views.of === 0 && data.length > 0 && <p className="text-muted-foreground">No Recipe is Archived.</p>}
      {listed.map(({ location, recipes, shown }) => (
        <section key={location.id} aria-label={`Recipes at ${location.name}`} className="grid grid-cols-1 gap-2">
          <h2 className="text-base font-semibold">
            <Link to={`/locations/${encodeURIComponent(location.id)}`} className="underline-offset-4 hover:underline">
              {location.name}
            </Link>
          </h2>
          {shown.length === 0 ? (
            <p className="text-sm text-muted-foreground">{recipes.length === 0 ? "No Recipes here yet." : <>Its Recipes are all <OtherView view={view}>Archived</OtherView>.</>}</p>
          ) : view.second ? (
            <RecipesTable
              label={`Archived Recipes at ${location.name}`}
              recipes={shown}
              slots={false}
              archived
              // For whoever restores it on its page: an Admin, or Staff working at its Location.
              action={mayChangeAt(location.id) ? (recipe) => <RestoreButton restoring={restoring} path={`/recipes/${recipe.id}`} name={recipeName(recipe)} /> : undefined}
            />
          ) : (
            <RecipesTable label={`Recipes at ${location.name}`} recipes={shown} slots />
          )}
        </section>
      ))}
    </section>
  );
}
