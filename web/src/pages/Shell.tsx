import { ChevronDownIcon, MenuIcon, MonitorIcon, MoonIcon, SunIcon } from "lucide-react";
import { useState } from "react";
import { Link, NavLink, Outlet, useMatch } from "react-router";
import { useAuth, useIsAdmin, useQuestionsInUse } from "@/auth";
import { InfoTip } from "@/components/info-tip";
import { Logo, Logomark } from "@/components/logo";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { chooseTheme, type ThemeChoice, useThemeChoice } from "@/lib/theme";

/**
 * The signed-in frame: a header with the main navigation and the account menu, which holds Connected Apps and
 * Sign out, all in one menu on a narrow screen, and a page. The theme button stays in the header at every width.
 * Every page is at most 1152 px wide, but a Draft's, a workspace of steps, graph and inspector, grows to 1600 px
 * (#623), and the header with it so their edges line up.
 */
export function Shell() {
  const { state, signOut } = useAuth();
  const width = useMatch("/library/drafts/:id") ? "max-w-[100rem]" : "max-w-6xl";
  const [signingOut, setSigningOut] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const account = state.status === "signed-in" ? state.account : undefined;

  async function handleSignOut() {
    setSigningOut(true);
    try {
      await signOut();
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <div className="flex min-h-svh flex-col bg-background">
      <header className="border-b">
        <div className={`mx-auto flex h-14 ${width} items-center gap-4 px-4`}>
          <Link to="/" className="shrink-0">
            <Logo className="h-7" />
          </Link>
          {/* With an Admin's links, a short name and the theme button the row needs about 890 px, so below lg (1024),
              an iPad held upright included, it is in a menu. Its links don't wrap: a longer name truncates instead. */}
          <div className="hidden min-w-0 flex-1 items-center gap-4 lg:flex">
            <MainNav className="flex flex-1 items-center gap-4 text-sm whitespace-nowrap" />
            {account && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm" className="min-w-0 shrink text-muted-foreground" data-testid="signed-in-account">
                    <span className="truncate">{account.name}</span>
                    <ChevronDownIcon />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem asChild>
                    <Link to="/connected-apps">Connected Apps</Link>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem disabled={signingOut} onSelect={() => void handleSignOut()}>
                    Sign out
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {account?.role === "viewer" && <ViewerRole />}
          </div>
          <ThemeMenu className="ml-auto lg:ml-0 lg:size-7" />
          <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
            <SheetTrigger asChild>
              <Button variant="outline" size="icon" className="lg:hidden">
                <MenuIcon />
                <span className="sr-only">Menu</span>
              </Button>
            </SheetTrigger>
            {/* Scrolls on a small phone held sideways, which still gets the menu, so Sign out stays in reach. Opens with
                focus on the first link, where Radix would pass over the links to Sign out. */}
            <SheetContent
              className="overflow-y-auto"
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                (event.currentTarget as HTMLElement).querySelector("a")?.focus();
              }}
            >
              <SheetHeader>
                <SheetTitle className="flex items-center gap-2">
                  <Logomark className="size-6" />
                  Decent Sync
                </SheetTitle>
                {account && <SheetDescription className="wrap-anywhere">Signed in as {account.name}</SheetDescription>}
                {account?.role === "viewer" && <ViewerRole />}
              </SheetHeader>
              <MainNav className="grid px-4 text-base *:py-2" onNavigate={() => setMenuOpen(false)} />
              <SheetFooter>
                <nav aria-label="Account" className="grid text-base *:py-2">
                  <NavLink to="/connected-apps" className={navLinkClass} onClick={() => setMenuOpen(false)}>
                    Connected Apps
                  </NavLink>
                </nav>
                <Button variant="outline" onClick={handleSignOut} disabled={signingOut}>
                  Sign out
                </Button>
              </SheetFooter>
            </SheetContent>
          </Sheet>
        </div>
      </header>
      <main className={`mx-auto w-full ${width} flex-1 p-4`}>
        <Outlet />
      </main>
    </div>
  );
}

/** "Viewer", beside a Viewer's name, with what a Viewer may do in a tooltip. */
function ViewerRole() {
  return (
    <span className="flex shrink-0 items-center gap-1">
      <Badge variant="secondary">Viewer</Badge>
      <InfoTip label="About Viewers">
        <p>You can see everything Staff see, and change nothing. An Admin can change your role.</p>
      </InfoTip>
    </span>
  );
}

const THEMES: { choice: ThemeChoice; label: string; Icon: typeof SunIcon }[] = [
  { choice: "light", label: "Light", Icon: SunIcon },
  { choice: "dark", label: "Dark", Icon: MoonIcon },
  { choice: "system", label: "System", Icon: MonitorIcon },
];

/**
 * The theme button, whose icon shows the choice rather than the theme in effect, so someone on System sees that the
 * page follows their device. The choice is kept in this browser (`src/lib/theme.ts`).
 */
function ThemeMenu({ className }: { className: string }) {
  const choice = useThemeChoice();
  const { Icon } = THEMES.find((theme) => theme.choice === choice)!;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="icon" className={className}>
          <Icon />
          <span className="sr-only">Theme</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuRadioGroup value={choice} onValueChange={(value) => chooseTheme(value as ThemeChoice)}>
          {THEMES.map(({ choice, label, Icon }) => (
            <DropdownMenuRadioItem key={choice} value={choice}>
              <Icon />
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The pages every account reaches, Questions only where they are in use, and Accounts for an Admin: in the top bar, or
 * in the menu on a narrow screen.
 */
function MainNav({ className, onNavigate }: { className: string; onNavigate?: () => void }) {
  const isAdmin = useIsAdmin();
  const questionsInUse = useQuestionsInUse();
  return (
    <nav aria-label="Main" className={className}>
      {/* The home page, first (#543): `end`, so it is the current page only there, every other path being under it. */}
      <NavLink to="/" end className={navLinkClass} onClick={onNavigate}>
        Overview
      </NavLink>
      <NavLink to="/shots" className={navLinkClass} onClick={onNavigate}>
        Shots
      </NavLink>
      <NavLink to="/steam-records" className={navLinkClass} onClick={onNavigate}>
        Steam Records
      </NavLink>
      {/* Only the link: the Questions page and each Question still open by their address (#779). */}
      {questionsInUse && (
        <NavLink to="/questions" className={navLinkClass} onClick={onNavigate}>
          Questions
        </NavLink>
      )}
      <NavLink to="/library" className={navLinkClass} onClick={onNavigate}>
        Library
      </NavLink>
      <NavLink to="/machines" className={navLinkClass} onClick={onNavigate}>
        Machines
      </NavLink>
      <NavLink to="/locations" className={navLinkClass} onClick={onNavigate}>
        Locations
      </NavLink>
      {isAdmin && (
        <NavLink to="/accounts" className={navLinkClass} onClick={onNavigate}>
          Accounts
        </NavLink>
      )}
    </nav>
  );
}

function navLinkClass({ isActive }: { isActive: boolean }): string {
  return isActive ? "font-medium" : "text-muted-foreground hover:text-foreground";
}
