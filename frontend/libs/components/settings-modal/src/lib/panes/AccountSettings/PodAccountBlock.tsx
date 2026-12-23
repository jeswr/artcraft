import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import {
  APPROVAL_RETRY_TEXT,
  ERROR_TEXT,
  type OriginApproval,
  originApprovalText,
  POD_PROVIDERS,
  type PodSession,
  type PodSessionErrorKind,
  type PodSessionState,
  STORAGE_UNKNOWN_TEXT,
  UNSUPPORTED_TEXT,
  usePodSessionOrNull,
  usePodSessionState,
} from "@storyteller/pod-session";
import { OpenUrl } from "@storyteller/tauri-api";
import { Button } from "@storyteller/ui-button";
import { Input } from "@storyteller/ui-input";
import { ConfirmAction } from "./ConfirmAction";
import { PodCopyStatus } from "./PodCopyStatus";

/** Settings block for the Solid pod session. Renders nothing without a session provider. */
export const PodAccountBlock = () => {
  const session = usePodSessionOrNull();
  if (!session) return null;
  return (
    <>
      <PodAccountBlockInner session={session} />
      <hr className="border-ui-panel-border" />
    </>
  );
};

const PodAccountBlockInner = ({ session }: { session: PodSession }) => {
  const state = usePodSessionState(session);
  // A window that may still hold sign-in data from an earlier session only finishes removing it.
  const finishing = session.finishing() && !session.inPodMode() && state.kind !== "leaving";

  useEffect(() => {
    void session.start();
  }, [session]);

  return (
    <section className="flex flex-col gap-3" aria-labelledby="pod-account-heading" data-testid="pod-account">
      <h3 id="pod-account-heading" className="font-mono text-[11px] font-semibold uppercase tracking-[0.12em]">
        Solid pod
      </h3>
      {/* A change that happens away from focus is announced here. */}
      <div role="status" aria-live="polite" className="text-sm text-base-fg/80">
        {finishing ? "Disconnecting did not finish: your sign-in may still be stored on this computer." : <StatusText state={state} podWindow={session.inPodMode()} />}
      </div>
      {state.kind === "connected" && !state.storageUnknown && <PodCopyStatus approval={state.approval} />}
      <PodControls session={session} state={state} finishing={finishing} />
      {!finishing && <HowThisWorks />}
    </section>
  );
};

/** What connecting really does. Every claim here is a promise: keep it true, and keep it reachable. */
const HowThisWorks = () => (
  <details className="text-xs text-base-fg/70" data-testid="pod-how">
    <summary className="w-fit cursor-pointer">How this works</summary>
    <ul className="mt-2 flex list-disc flex-col gap-1 pl-4">
      <li>New generations, uploads and edits are copied to your pod, with their prompt and settings.</li>
      <li>ArtCraft's servers still receive your work, as they do without a pod.</li>
      <li>Deleting an item in ArtCraft while connected also deletes its pod copy. Items deleted at other times stay in your pod until you remove them here.</li>
      <li>3D scenes, files over 100 MB and a few less common formats are not copied.</li>
      <li>While connected, usage analytics are off, and ArtCraft can reach only its own services, your provider, your pod, and Google Fonts and unpkg.com for fonts and graphics settings.</li>
      <li>Connecting and disconnecting reload ArtCraft, so save your work first.</li>
    </ul>
  </details>
);

const Address = ({ children, testId }: { children: string; testId?: string }) => (
  <span className="break-all font-medium text-base-fg" data-testid={testId}>
    {children}
  </span>
);

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Why an address is needed, by what the app's dialog will say it is for. */
const NeededFor = ({ state }: { state: Extract<PodSessionState, { kind: "needs-approval" }> }) => {
  const origin = <Address>{state.origin}</Address>;
  switch (state.purpose) {
    case "sign-in":
      return state.webId ? (
        <>
          Your profile at <Address>{hostOf(state.webId)}</Address> says you sign in at {origin}.
        </>
      ) : (
        <>You sign in at {origin}.</>
      );
    case "app-identity":
      return <>Your provider recognises ArtCraft by a document at {origin}, ArtCraft's own address.</>;
    case "profile":
      return <>Your profile is at {origin}.</>;
    default:
      return <>Your pod is at {origin}.</>;
  }
};

const StatusText = ({ state, podWindow }: { state: PodSessionState; podWindow: boolean }) => {
  switch (state.kind) {
    case "unsupported":
      return <>Connecting a pod is not available: {UNSUPPORTED_TEXT[state.reason]}.</>;
    case "connected":
      return (
        <div className="flex flex-col gap-1">
          <span className="text-base font-semibold text-base-fg">Connected to {hostOf(state.webId)}</span>
          <span className="break-all text-xs text-base-fg/60" data-testid="pod-webid">
            {state.webId}
          </span>
          {state.storageUnknown && (
            <span className="text-amber-300" data-testid="pod-storage-unknown">
              {STORAGE_UNKNOWN_TEXT[state.storageUnknown]}
            </span>
          )}
          {state.approval && (
            <span className="text-amber-300 outline-none" data-testid="pod-origin-approval" data-pod-approval-text="" tabIndex={-1}>
              {originApprovalText(state.approval)}
            </span>
          )}
        </div>
      );
    case "connecting":
      return (
        <>
          Confirm <Address>{state.issuer}</Address> in ArtCraft's dialog.
        </>
      );
    case "needs-approval":
      return (
        <>
          <NeededFor state={state} />{" "}
          {state.wait === "asking"
            ? "Answer ArtCraft's dialog to go on."
            : `ArtCraft has not contacted it.${state.purpose === "app-identity" ? " Allowing it is normal" : " Only allow it if you recognise it"}; ArtCraft will reload.${state.wait ? ` ${APPROVAL_RETRY_TEXT[state.wait]}` : ""}`}
        </>
      );
    case "confirm-provider":
      return (
        <>
          {state.webId && (
            <>
              Your profile is at <Address>{hostOf(state.webId)}</Address>.{" "}
            </>
          )}
          You sign in at <Address testId="pod-provider">{state.provider}</Address>. Only continue if you recognise it: your
          browser opens there and may ask for your password.
        </>
      );
    case "signing-in":
      return state.provider ? (
        <>
          Sign in at <Address>{state.provider}</Address> in your browser, then come back here.
        </>
      ) : (
        <>Getting ready to sign in…</>
      );
    case "leaving":
      return <>Disconnecting and removing your sign-in from this computer…</>;
    case "signed-out-locally":
      return <>Disconnected on this computer, but your provider could not be told, so it may keep you signed in there for a while.</>;
    case "error":
      return podWindow ? <>Your pod is not connected.</> : <Value />;
    case "disconnected":
      if (state.outcome === "disconnected") return <>Disconnected. Your sign-in was removed from this computer.</>;
      if (state.outcome === "declined") return <>Not connected. You declined the confirmation.</>;
      if (state.outcome === "cancelled") {
        // The browser only when the attempt had opened the provider's page.
        return <>Sign-in cancelled.{state.browserOpened ? " You can close the sign-in page in your browser." : ""}</>;
      }
      return podWindow ? <>Your pod is not connected.</> : <Value />;
  }
};

const Value = () => <>Keep your own copy of everything you make, in storage you control.</>;

/** Errors that left the stored sign-in alone, so reconnecting can simply run again. */
const RETRYABLE: ReadonlySet<PodSessionErrorKind> = new Set(["origin-declined", "restore-failed"]);

/** The address typed in the form, and its setter. */
type Typed = readonly [string, (address: string) => void];

/** What can be pressed. Nothing here takes focus by itself: a stray Enter must not open the browser. */
const PodControls = ({ session, state, finishing }: { session: PodSession; state: PodSessionState; finishing: boolean }) => {
  // Kept here, not in the form: the form goes while the app asks, and comes back when nothing changed.
  const typed = useState("");
  const error = state.kind === "error" ? state.error : undefined;
  if (finishing) {
    return (
      <>
        {error && <ErrorText error={error} />}
        <FinishButton session={session} />
      </>
    );
  }
  switch (state.kind) {
    case "connecting":
    case "leaving":
      return null;
    case "needs-approval":
      return state.wait === "asking" ? null : (
        <Row>
          <Button onClick={() => void session.approveOrigin()}>Allow {state.origin}</Button>
          <Disconnect session={session} />
        </Row>
      );
    case "confirm-provider":
      return (
        <Row>
          <Button onClick={() => session.openBrowser()}>Sign in at {state.provider}</Button>
          <CancelButton session={session} />
        </Row>
      );
    case "signing-in":
      return <CancelButton session={session} />;
    case "connected":
      return <ConnectedActions session={session} approval={state.approval} />;
  }
  if (!session.inPodMode()) return state.kind === "unsupported" ? null : <ConnectForm session={session} error={error} typed={typed} />;
  return (
    <>
      {error && <ErrorText error={error} />}
      <Row>
        {session.canSignInAgain() && <Button onClick={() => void session.signInAgain()}>Sign in again</Button>}
        {error && RETRYABLE.has(error) && (
          <Button variant="secondary" onClick={() => void session.retry()}>
            Try again
          </Button>
        )}
        <Disconnect session={session} />
      </Row>
    </>
  );
};

const Row = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap gap-2">{children}</div>;

const CancelButton = ({ session }: { session: PodSession }) => (
  <Button variant="secondary" onClick={() => session.cancel()}>
    Cancel sign-in
  </Button>
);

const Disconnect = ({ session }: { session: PodSession }) => (
  <ConfirmAction label="Disconnect" confirm="Disconnect" title="Confirm disconnecting your pod" run={() => session.leave()}>
    ArtCraft stops saving to your pod and reloads, so save your work first. Everything already in your pod stays there.
  </ConfirmAction>
);

/** Finishes a disconnect that could not remove the stored sign-in. No question: it was already asked. */
const FinishButton = ({ session }: { session: PodSession }) => {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void session.leave().finally(() => setBusy(false));
      }}
    >
      Finish disconnecting
    </Button>
  );
};

/**
 * Connected: Allow for an address a background read needed, and Disconnect. Only the Allow click
 * asks about the address. While the dialog opens Allow keeps focus and its place, marked
 * aria-disabled, so a double or held Enter reaches no other control. A final answer removes Allow;
 * if focus was on it, focus moves to the answer. Focus that was anywhere else is left alone.
 */
const ConnectedActions = ({ session, approval }: { session: PodSession; approval?: OriginApproval }) => {
  const box = useRef<HTMLDivElement>(null);
  const asking = approval?.answer === "asking";
  const final = approval?.answer === "declined" || approval?.answer === "limit";
  // Read while rendering, before this commit removes Allow and the browser drops its focus.
  const allowFocused = !!box.current && document.activeElement === box.current.querySelector("[data-pod-allow]");
  useEffect(() => {
    if (!final || !allowFocused) return;
    box.current?.closest("section")?.querySelector<HTMLElement>("[data-pod-approval-text]")?.focus();
  }, [final, allowFocused]);
  return (
    <div ref={box} className="flex flex-wrap gap-2">
      {approval && !final && (
        <Button
          data-pod-allow=""
          aria-disabled={asking || undefined}
          className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          onClick={() => {
            if (!asking) void session.allowBlockedOrigin();
          }}
        >
          Allow {approval.origin}
        </Button>
      )}
      <Disconnect session={session} />
    </div>
  );
};

const ErrorText = ({ error }: { error: PodSessionErrorKind }) => (
  <p id="pod-error" role="alert" className="text-sm text-red-300">
    {ERROR_TEXT[error]}
  </p>
);

const ConnectForm = ({ session, error, typed }: { session: PodSession; error?: PodSessionErrorKind; typed: Typed }) => {
  const [address, setAddress] = typed;
  const check = session.configCheck();
  const unavailable = check !== "ok";
  const invalid = error === "invalid-issuer";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void session.connect(address);
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
      <div role="group" aria-label="Pod providers" className="flex flex-wrap gap-2">
        {POD_PROVIDERS.map(({ id, name, issuer }) => (
          <Button key={id} type="button" variant="secondary" className="normal-case tracking-normal" disabled={unavailable} onClick={() => void session.connect(issuer)}>
            {name}
          </Button>
        ))}
      </div>
      <div className="flex items-end gap-2">
        <Input
          id="pod-issuer"
          className="grow"
          label="Or enter your pod's address"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="solidcommunity.net"
          value={address}
          disabled={unavailable}
          isError={invalid}
          aria-invalid={invalid}
          aria-describedby={error ? "pod-error" : unavailable ? "pod-unavailable" : undefined}
          onChange={(e) => setAddress(e.target.value)}
        />
        <Button type="submit" className="h-10" disabled={unavailable || address.trim().length === 0}>
          Connect
        </Button>
      </div>
      {error && <ErrorText error={error} />}
      {unavailable && (
        <p id="pod-unavailable" className="text-xs text-base-fg/70">
          {ERROR_TEXT[check === "invalid" ? "invalid-config" : "not-configured"]}
        </p>
      )}
      <GetAPod />
    </form>
  );
};

/** Where a person without a pod gets one: the providers' own sign-up pages, in the browser. */
const GetAPod = () => {
  const [failed, setFailed] = useState(false);
  return (
    <p className="text-xs text-base-fg/70">
      No pod yet? Get one from{" "}
      {POD_PROVIDERS.filter((p) => p.signUpUrl).map(({ id, name, signUpUrl }, i) => (
        <span key={id}>
          {i > 0 && " or "}
          <button
            type="button"
            className="underline hover:text-base-fg"
            onClick={() => {
              setFailed(false);
              OpenUrl(signUpUrl!).catch(() => setFailed(true));
            }}
          >
            {name}
          </button>
        </span>
      ))}
      .{failed && <span role="alert"> Your browser could not be opened.</span>}
    </p>
  );
};
