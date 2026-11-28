import { ArchivedWhen } from "@/components/archived";
import { latestArchivedFirst } from "@/lib/archived";
import { useCallback } from "react";
import { Link } from "react-router";
import { useMayChange } from "@/auth";
import { LibraryNav } from "@/components/bean-batches";
import { DraftsCard } from "@/components/drafts";
import { PageTitleWithInfo } from "@/components/info-tip";
import { ListToolbar, OtherView, RestoreButton, useListView, useRestore } from "@/components/list-toolbar";
import { ProfileBadges, profilePagePath, profilePath, profileTitle } from "@/components/profiles";
import { shownAtText } from "@/components/shown-locations";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api, type ProfileSummary } from "@/lib/api";
import { ARCHIVED_VIEW, foundText, listViews, matchToo, wordsMatch } from "@/lib/list-views";
import { DETAILS_POLL_MS, usePolled } from "@/lib/use-polled";

/**
 * The Library's Profiles and the Locations showing each, with the Drafts
 * being written or changed here above them (#579), and New Profile, which
 * starts one. A Viewer sees no Drafts and starts none. Profiles are found
 * by title or author. The list opens on those not Archived, and lists the
 * Archived ones in a view of their own, each restored from its row (#738).
 */
export function ProfilesPage() {
  const mayChange = useMayChange();
  const load = useCallback(async () => (await api<{ profiles: ProfileSummary[] }>("GET", "/profiles")).profiles, []);
  const { data: profiles, error, reload } = usePolled(load, DETAILS_POLL_MS);
  const view = useListView(ARCHIVED_VIEW);
  const restoring = useRestore(reload);
  const views = profiles && listViews(profiles, (profile) => profile.archived, (profile) => wordsMatch([profile.title, profile.author], view.search), view.second);
  // The Archived view lists the latest Archived first, and those with no day last (#740).
  const shown = view.second ? latestArchivedFirst(views?.shown ?? []) : (views?.shown ?? []);
  const searched = view.search.trim() !== "";

  return (
    <section className="grid gap-6">
      <div className="grid gap-1">
        <PageTitleWithInfo title="Profiles">
          <p>
            The programs the machines follow, each shown or hidden at each Location. A Profile has one row here, whatever
            versions it has had. A Profile created on a tablet joins the Library shown at that tablet's Location only, and is written to
            every tablet there. Hiding or deleting it on a tablet hides it at that tablet's Location only. New steps saved
            over a Profile that is then shown nowhere else are its next version; saved beside it, they are a Profile of
            their own, which says the Profile it was started from. A Profile is written here as a Draft, which is on no
            tablet until it is published.
          </p>
        </PageTitleWithInfo>
        <LibraryNav />
        <ListToolbar
          label="Profiles"
          action={
            mayChange && (
              <Button asChild>
                <Link to="/library/profiles/new">New Profile</Link>
              </Button>
            )
          }
          find="Find a Profile"
          placeholder="Title or author"
          view={view}
          about={<>Archived Profiles are shown nowhere and hidden on every tablet that holds them. They are kept so past Shots still name them.</>}
          counts={views?.counts}
          count={views && foundText(view.search, shown.length, views.of, "Profile", "Profiles")}
          elsewhere={views && searched && views.elsewhere > 0 ? (view.second ? matchToo(views.elsewhere, "current Profile", "current Profiles") : matchToo(views.elsewhere, "Archived Profile", "Archived Profiles")) : undefined}
        />
      </div>

      {/* Drafts are being written now, so they stand with what is current. */}
      {mayChange && !view.second && <DraftsCard />}

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {profiles?.length === 0 && <p className="text-muted-foreground">No Profiles yet. They join the Library as tablets at a Location report them.</p>}
      {restoring.notice}
      {views && profiles.length > 0 && views.of === 0 && <p className="text-muted-foreground">{view.second ? "No Profile is Archived." : <>Every Profile is <OtherView view={view}>Archived</OtherView>.</>}</p>}
      {shown.length > 0 && view.second && (
        <div className="min-w-0 rounded-lg border">
          <Table aria-label="Archived Profiles">
            <TableHeader>
              <TableRow>
                <TableHead>Title</TableHead>
                <TableHead>Author</TableHead>
                <TableHead className="max-sm:hidden">Archived</TableHead>
                {mayChange && (
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((profile) => (
                <TableRow key={profile.id}>
                  <TableCell className="font-medium">
                    <Link to={profilePagePath(profile)} className="underline-offset-4 hover:underline">
                      {profileTitle(profile)}
                    </Link>
                    <div className="sm:hidden">
                      <ArchivedWhen item={profile} inline />
                    </div>
                  </TableCell>
                  <TableCell>{profile.author || <span className="text-muted-foreground">-</span>}</TableCell>
                  <TableCell className="max-sm:hidden">
                    <ArchivedWhen item={profile} />
                  </TableCell>
                  {mayChange && (
                    <TableCell className="text-right">
                      {/* By the address of its page, as its page restores it. */}
                      <RestoreButton restoring={restoring} path={`/profiles/${encodeURIComponent(profile.profileId ?? profile.id)}`} name={profileTitle(profile)} />
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      {shown.length > 0 && !view.second && (
        <div className="min-w-0 rounded-lg border">
          <Table aria-label="Profiles">
            <TableHeader>
              <TableRow>
                <TableHead>Title</TableHead>
                <TableHead>Author</TableHead>
                <TableHead>Shown at</TableHead>
                <TableHead>Created at</TableHead>
                <TableHead>Kind</TableHead>
                <TableHead>Versions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((profile) => (
                <TableRow key={profile.id}>
                  <TableCell className="font-medium">
                    <Link to={profilePagePath(profile)} className="underline-offset-4 hover:underline">
                      {profileTitle(profile)}
                    </Link>
                    {profile.startedFrom && (
                      <div className="text-xs font-normal text-muted-foreground">
                        Started from{" "}
                        <Link to={profilePath(profile.startedFrom.profileId)} className="underline underline-offset-4">
                          {profileTitle(profile.startedFrom)}
                        </Link>
                      </div>
                    )}
                  </TableCell>
                  <TableCell>{profile.author || <span className="text-muted-foreground">-</span>}</TableCell>
                  <TableCell>{shownAtText(profile)}</TableCell>
                  <TableCell>{profile.createdLocation?.name ?? <span className="text-muted-foreground">-</span>}</TableCell>
                  <TableCell>
                    <ProfileBadges profile={profile} />
                  </TableCell>
                  <TableCell className="tabular-nums">{profile.versions ?? <span className="text-muted-foreground">-</span>}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}
