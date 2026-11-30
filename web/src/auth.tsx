import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, type Account, type Session, api, onRefusal } from "@/lib/api";

type AuthState =
  | { status: "loading" }
  | { status: "unreachable" }
  | { status: "signed-out"; setupRequired: false }
  | { status: "signed-out"; setupRequired: true; passwordMinLength: number }
  | { status: "signed-in"; account: Account; questionsInUse: boolean };

/** Signed in, as a session read or a sign-in answered. */
function signedInAs({ account, questionsInUse }: Session): AuthState {
  return { status: "signed-in", account, questionsInUse: questionsInUse === true };
}

interface Auth {
  state: AuthState;
  setUp(input: { name: string; email: string; password: string }): Promise<void>;
  signIn(input: { email: string; password: string }): Promise<void>;
  /** Creates the account an invite link offers, and signs it in. */
  acceptInvite(secret: string, input: { name: string; password: string }): Promise<void>;
  /** Sets the new password a password reset link offers, and signs its account in. */
  redeemPasswordReset(secret: string, input: { password: string }): Promise<void>;
  signOut(): Promise<void>;
  /**
   * Reads the session again, such as after an Admin changes their own account or switches Questions on or off at a
   * Location. With `keepOnFailure`, a read that fails for any reason, the setup check after a 401 included, leaves the
   * state as it is rather than leaving the page for "can't be reached"; the next refused request reads the session again.
   */
  refresh(options?: { keepOnFailure?: boolean }): Promise<void>;
}

// The auth flows' own requests. A refusal answers the request alone, such as a wrong password at sign-in or
// nobody signed in at the session check, so it is not reported; the session check would otherwise wait for itself.
function authApi<T>(method: string, path: string, body?: unknown): Promise<T> {
  return api<T>(method, path, body, { reportRefusal: false });
}

/** Who is signed in now, as the server says. */
async function readSession(): Promise<AuthState> {
  try {
    return signedInAs(await authApi<Session>("GET", "/session"));
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) return { status: "unreachable" };
    try {
      const setup = await authApi<{ required: boolean; passwordMinLength: number }>("GET", "/setup");
      return setup.required
        ? { status: "signed-out", setupRequired: true, passwordMinLength: setup.passwordMinLength }
        : { status: "signed-out", setupRequired: false };
    } catch {
      return { status: "unreachable" };
    }
  }
}

const AuthContext = createContext<Auth | undefined>(undefined);

/**
 * Who is signed in, and whether the server still needs its first Admin.
 * While someone is signed in, any request the server refuses with 401 or 403
 * reads the session again before its caller sees the refusal. A session
 * that ended signs them out, so Gate sends them to sign-in; a changed role
 * or set of Locations applies at once.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: "loading" });
  // The newest session read, or the state the newest sign-in or sign-out set. A read's answer applies only if
  // nothing overtook it, so one the server answered before someone signed out can't sign them back in.
  const latest = useRef<Promise<AuthState> | undefined>(undefined);
  // The state in effect, which a read that keeps it on failure resolves to.
  const current = useRef<AuthState>(state);
  const settle = useCallback((next: AuthState) => {
    current.current = next;
    setState(next);
  }, []);

  const change = useCallback(
    (next: AuthState) => {
      latest.current = Promise.resolve(next);
      settle(next);
    },
    [settle],
  );

  // Resolves to the state in effect once it is done: its own answer, or that of what overtook it.
  const reread = useCallback(
    (keepOnFailure = false): Promise<AuthState> => {
      const read: Promise<AuthState> = readSession().then((found) => {
        if (latest.current !== read) return latest.current!;
        const next = keepOnFailure && found.status === "unreachable" ? current.current : found;
        settle(next);
        return next;
      });
      latest.current = read;
      return read;
    },
    [settle],
  );

  useEffect(() => {
    void reread();
  }, [reread]);

  const signedIn = state.status === "signed-in";
  useEffect(() => {
    if (!signedIn) return;
    // The server may have answered a read already under way before it refused a request, even one sent first, so
    // only a read sent after a refusal arrives answers it. Refusals that arrive during a read share the next one.
    let reading: Promise<AuthState> | undefined;
    let following: Promise<AuthState> | undefined;
    let signedOut = false;
    const read = (): Promise<AuthState> => {
      if (!reading) {
        return (reading = reread().finally(() => {
          reading = undefined;
        }));
      }
      return (following ??= reading.then((found) => {
        following = undefined;
        // Nobody signed in, or the server unreachable, answers them all: Gate is leaving the page.
        return found.status === "signed-in" ? read() : found;
      }));
    };
    return onRefusal(async () => {
      // A read left nobody signed in, or the server unreachable, and Gate is leaving the page.
      if (signedOut) return;
      if ((await read()).status !== "signed-in") signedOut = true;
    });
  }, [signedIn, reread]);

  const auth = useMemo<Auth>(
    () => ({
      state,
      async setUp(input) {
        try {
          change(signedInAs(await authApi<Session>("POST", "/setup", input)));
        } catch (error) {
          // Someone else finished setup first, so sign-in replaces this screen.
          if (error instanceof ApiError && error.status === 409) change({ status: "signed-out", setupRequired: false });
          throw error;
        }
      },
      async signIn(input) {
        change(signedInAs(await authApi<Session>("POST", "/session", input)));
      },
      async acceptInvite(secret, input) {
        change(signedInAs(await authApi<Session>("POST", `/invite-links/${encodeURIComponent(secret)}/accept`, input)));
      },
      async redeemPasswordReset(secret, input) {
        change(signedInAs(await authApi<Session>("POST", `/password-reset-links/${encodeURIComponent(secret)}/redeem`, input)));
      },
      async signOut() {
        try {
          await authApi("DELETE", "/session");
        } catch (error) {
          // Already signed out on the server, for example after it expired.
          if (!(error instanceof ApiError && error.status === 401)) throw error;
        }
        change({ status: "signed-out", setupRequired: false });
      },
      async refresh(options) {
        await reread(options?.keepOnFailure);
      },
    }),
    [state, change, reread],
  );

  return <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>;
}

export function useAuth(): Auth {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error("useAuth needs an AuthProvider");
  return auth;
}

/**
 * Whether the signed-in account is an Admin. Staff read everything but other
 * accounts' personal information, and change only which of their Locations a
 * Machine is at; pages leave out what Staff cannot do.
 */
export function useIsAdmin(): boolean {
  const { state } = useAuth();
  return state.status === "signed-in" && state.account.role === "admin";
}

/**
 * Whether the signed-in account may change anything: an Admin or Staff, but
 * not a Viewer, who sees what Staff see and changes nothing. Pages leave out
 * every control that changes something for a Viewer, the ones Staff use
 * anywhere included, but none of the states they show.
 */
export function useMayChange(): boolean {
  const { state } = useAuth();
  return state.status === "signed-in" && state.account.role !== "viewer";
}

/** The ids of the Locations a signed-in Staff member works at; none for an Admin, a Viewer or while signed out. */
export function useStaffLocationIds(): Set<string> {
  const { state } = useAuth();
  const locations = state.status === "signed-in" ? state.account.locations : [];
  return useMemo(() => new Set(locations.map((location) => location.id)), [locations]);
}

/**
 * Whether Questions are in use: the server has a key for the model provider and at least one Location answers
 * Questions. The main nav shows Questions only then; the Questions page still opens by its address.
 */
export function useQuestionsInUse(): boolean {
  const { state } = useAuth();
  return state.status === "signed-in" && state.questionsInUse;
}
