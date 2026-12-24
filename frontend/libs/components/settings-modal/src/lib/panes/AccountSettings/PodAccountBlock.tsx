import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import {
  APPROVAL_RETRY_TEXT,
  ERROR_TEXT,
  type OriginApproval,
  originApprovalText,
  POD_PROVIDERS,
  type PodProvider,
  type PodSession,
  type PodSessionErrorKind,
  type PodSessionState,
  SIGNED_OUT_HERE_TEXT,
  STORAGE_UNKNOWN_TEXT,
  UNSUPPORTED_SENTENCE,
  UNSUPPORTED_TEXT,
  usePodSessionOrNull,
  usePodSessionState,
} from "@storyteller/pod-session";
import { OpenUrl } from "@storyteller/tauri-api";
import { Button } from "@storyteller/ui-button";
import { Input } from "@storyteller/ui-input";
import { ConfirmAction } from "./ConfirmAction";
import { PodCopyStatus } from "./PodCopyStatus";

/** The heading of the pod's part of Settings. */
export const POD_HEADING_ID = "pod-account-heading";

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
    <section className="flex flex-col gap-3" aria-labelledby={POD_HEADING_ID} data-testid="pod-account">
      {/* Settings opened for the pod puts the focus here (see `settings-modal.tsx`). */}
      <h3 id={POD_HEADING_ID} tabIndex={-1} className="scroll-mt-3 text-base font-semibold text-base-fg focus-visible:!outline-none">
        Your own copy (Solid pod)
      </h3>
      {/* A change that happens away from focus is announced here. */}
      <div role="status" aria-live="polite" className="text-sm text-base-fg/80">
        {finishing ? "Disconnecting did not finish: your sign-in may still be stored on this computer." : <StatusText session={session} state={state} />}
      </div>
      {state.kind === "connected" && (
        <Details>
          Your address: <span className="break-all" data-testid="pod-webid">{state.webId}</span>
        </Details>
      )}
      {state.kind === "unsupported" && <Details>Why: {UNSUPPORTED_TEXT[state.reason]}.</Details>}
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
      <li>New pictures, videos, sounds, 3D files, mood boards and saved 3D scenes are copied to your pod. Pictures keep their prompt and settings.</li>
      <li>ArtCraft's servers still get your work, just as before.</li>
      <li>ArtCraft never changes who can see your pod.</li>
      <li>If you delete something in ArtCraft while connected, its copy in your pod is deleted too, unless another account on this computer uses it. What you delete at other times stays in your pod until you remove it here.</li>
      <li>Copies of 3D scenes are the exception: ArtCraft never deletes them. You can delete them on your pod's website.</li>
      <li>Files over 100 MB, 3D scenes over 2 MB and a few rare formats are not copied.</li>
      <li>While connected, ArtCraft sends no usage statistics. It can reach only its own services, your pod and where you sign in to it, and Google Fonts and unpkg.com for fonts and graphics settings.</li>
      <li>Connecting and disconnecting reload ArtCraft. Save your work first.</li>
    </ul>
  </details>
);

const Details = ({ children }: { children: ReactNode }) => (
  <details className="text-xs text-base-fg/70">
    <summary className="w-fit cursor-pointer">Details</summary>
    <p className="mt-1">{children}</p>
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
      return <>Your pod recognises ArtCraft by a page at {origin}, ArtCraft's own address.</>;
    case "profile":
      return <>Your profile is at {origin}.</>;
    default:
      return <>Your pod is at {origin}.</>;
  }
};

const StatusText = ({ session, state }: { session: PodSession; state: PodSessionState }) => {
  const podWindow = session.inPodMode();
  switch (state.kind) {
    case "unsupported":
      return <>{UNSUPPORTED_SENTENCE}</>;
    case "connected":
      return (
        <div className="flex flex-col gap-1">
          <span className="text-base font-semibold text-base-fg">Connected to {hostOf(state.webId)}</span>
          {state.storageUnknown && (
            <span className="text-status-warning" data-testid="pod-storage-unknown">
              {STORAGE_UNKNOWN_TEXT[state.storageUnknown]}
            </span>
          )}
          {state.approval && (
            <span className="text-status-warning outline-none" data-testid="pod-origin-approval" data-pod-approval-text="" tabIndex={-1}>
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
      return <>{SIGNED_OUT_HERE_TEXT}</>;
    case "error":
      return podWindow ? <>Your pod is not connected.</> : <Value />;
    case "disconnected":
      if (state.outcome === "disconnected") return <>Disconnected. Everything in your pod is still there. Your sign-in was removed from this computer.</>;
      if (state.outcome === "declined") {
        return <>Not connected. Press {podWindow && !session.canTryAnotherAddress() ? "Sign in again" : "Connect"} when you are ready.</>;
      }
      if (state.outcome === "cancelled") {
        // The browser only when the attempt had opened the provider's page.
        return <>Sign-in cancelled.{state.browserOpened ? " You can close the sign-in page in your browser." : ""}</>;
      }
      return podWindow ? <>Your pod is not connected.</> : <Value />;
  }
};

/** What a pod is and what it is for: the only place that explains the word. */
const Value = () => (
  <>Keep a copy of what you make in a pod: online storage that belongs to you, not to ArtCraft. You choose who runs it.</>
);

/** Errors that left the stored sign-in alone, so reconnecting can simply run again. */
const RETRYABLE: ReadonlySet<PodSessionErrorKind> = new Set(["origin-declined", "restore-failed"]);

/** What the form remembers while it is away: it goes while the app asks, and comes back when nothing changed. */
type Draft = { address: string | null; path: Path | null };
/** The answer to the one question a new person is asked first. */
type Path = "need" | "have";
type DraftState = readonly [Draft, (change: Partial<Draft>) => void];

/** What can be pressed. Nothing here takes focus by itself: a stray Enter must not open the browser. */
const PodControls = ({ session, state, finishing }: { session: PodSession; state: PodSessionState; finishing: boolean }) => {
  const [draft, setDraft] = useState<Draft>({ address: null, path: null });
  const form: DraftState = [draft, (change) => setDraft((before) => ({ ...before, ...change }))];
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
  if (!session.inPodMode()) return state.kind === "unsupported" ? null : <ConnectForm session={session} error={error} draft={form} />;
  // Nothing was ever connected here: the address may be the wrong one, so another can be typed at once.
  if (session.canTryAnotherAddress()) {
    return (
      <>
        <ConnectForm session={session} error={error} draft={form} />
        <StopConnecting session={session} />
      </>
    );
  }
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

/** The way out for a person who never got connected. It does what Disconnect does. */
const StopConnecting = ({ session }: { session: PodSession }) => (
  <ConfirmAction label="Stop connecting" confirm="Stop connecting" title="Confirm to stop connecting" run={() => session.leave()}>
    ArtCraft forgets this address and reloads, so save your work first. Your pod is not changed.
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

const ErrorText = ({ error, starting = false }: { error: PodSessionErrorKind; /** In the form, where Connect starts over. */ starting?: boolean }) => (
  <p id="pod-error" role="alert" className="text-sm text-status-error">
    {starting && error === "origin-declined" ? "Your pod is not connected: you did not allow an address it needs. Press Connect to be asked again." : ERROR_TEXT[error]}
  </p>
);

/** A service as a person knows it: its name when it is one of the known ones, otherwise its host. */
const serviceName = (origin: string): string => POD_PROVIDERS.find(({ issuer }) => new URL(issuer).origin === origin)?.name ?? hostOf(origin);

const PATHS: readonly (readonly [Path, string])[] = [
  ["need", "I need a pod"],
  ["have", "I have a pod"],
];

/** Getting connected: the service of last time, then one question, then only what the answer needs. */
const ConnectForm = ({ session, error, draft }: { session: PodSession; error?: PodSessionErrorKind; draft: DraftState }) => {
  const [{ path }, change] = draft;
  // A service chosen by its button: when nothing comes of it, its address is the one to go on from.
  const connectTo = (service: string) => {
    change({ path: "have", address: null });
    void session.connect(service);
  };
  const panel = useId();
  const check = session.configCheck();
  const unavailable = check !== "ok";
  const last = session.lastService();
  // Something was typed before, here or in the window before this one: go on from there.
  const shown = path ?? (session.triedAddress() !== null || session.inPodMode() || error === "invalid-issuer" ? "have" : null);
  return (
    <div className="flex flex-col gap-3">
      {last && !session.inPodMode() && <LastService session={session} connectTo={connectTo} service={last} disabled={unavailable} />}
      <div role="group" aria-label="Do you have a pod?" className="flex flex-wrap gap-2">
        {PATHS.map(([id, label]) => (
          <Button
            key={id}
            variant="secondary"
            className={shown === id ? "border-base-fg bg-base-fg/10" : undefined}
            disabled={unavailable}
            aria-expanded={shown === id}
            aria-controls={panel}
            onClick={() => change({ path: id })}
          >
            {label}
          </Button>
        ))}
      </div>
      <div id={panel} className="empty:hidden">
        {shown === "need" && <GetAPod connectTo={connectTo} />}
        {shown === "have" && <WhereIsIt session={session} connectTo={connectTo} error={error} draft={draft} />}
      </div>
      {error && <ErrorText error={error} starting />}
      {unavailable && (
        <p id="pod-unavailable" className="text-xs text-base-fg/70">
          {ERROR_TEXT[check === "invalid" ? "invalid-config" : "not-configured"]}
        </p>
      )}
    </div>
  );
};

/** After a disconnect: the same service again in one press. Only its address was kept, and it can go. */
const LastService = ({ session, connectTo, service, disabled }: { session: PodSession; connectTo: (service: string) => void; service: string; disabled: boolean }) => (
  <div className="flex flex-col gap-1">
    <div className="flex flex-wrap items-center gap-3">
      <Button className="normal-case tracking-normal" disabled={disabled} onClick={() => connectTo(service)}>
        Connect to {serviceName(service)} again
      </Button>
      <TextButton
        onClick={() => {
          session.forgetLastService();
          // This button goes: keep the person's place.
          document.getElementById(POD_HEADING_ID)?.focus();
        }}
      >
        Forget it
      </TextButton>
    </div>
    <p className="text-xs text-base-fg/70">The address of this service is kept on this computer until you press Forget it.</p>
  </div>
);

const TextButton = ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
  <button type="button" className="w-fit text-sm text-status-link underline" onClick={onClick}>
    {children}
  </button>
);

/** For a person with a pod: the known services in one press, or an address. */
const WhereIsIt = ({ session, connectTo, error, draft: [{ address }, change] }: { session: PodSession; connectTo: (service: string) => void; error?: PodSessionErrorKind; draft: DraftState }) => {
  const invalid = error === "invalid-issuer";
  // What was typed before the window was built again, to correct rather than type anew.
  const value = address ?? session.triedAddress()?.replace(/^https:\/\//, "") ?? "";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void session.connect(value);
  };
  return (
    <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
      <div role="group" aria-label="Where is it?" className="flex flex-col gap-2">
        <p aria-hidden="true">Where is it?</p>
        <div className="flex flex-wrap gap-2">
          {POD_PROVIDERS.map(({ id, name, issuer }) => (
            <Button key={id} type="button" variant="secondary" className="normal-case tracking-normal" onClick={() => connectTo(issuer)}>
              {name}
            </Button>
          ))}
        </div>
      </div>
      <div className="flex items-end gap-2">
        <Input
          id="pod-issuer"
          className="grow"
          label="Somewhere else: your pod's address"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="solidcommunity.net"
          value={value}
          isError={invalid}
          aria-invalid={invalid}
          aria-describedby={error ? "pod-error" : undefined}
          onChange={(e) => change({ address: e.target.value })}
        />
        <Button type="submit" className="h-10" disabled={value.trim().length === 0}>
          Connect
        </Button>
      </div>
    </form>
  );
};

/** For a person without one: who gives pods away, and the way back from their website. */
const GetAPod = ({ connectTo }: { connectTo: (service: string) => void }) => {
  const [visited, setVisited] = useState<PodProvider | null>(null);
  const [failed, setFailed] = useState(false);
  const signUp = (provider: PodProvider) => {
    setFailed(false);
    OpenUrl(provider.signUpUrl!).then(
      () => setVisited(provider),
      () => setFailed(true),
    );
  };
  return (
    <div className="flex flex-col gap-3">
      <p>Pick a service to keep your pod. You sign up on its website. These services are not run by ArtCraft.</p>
      <ul className="flex flex-col gap-2">
        {POD_PROVIDERS.filter((provider) => provider.signUpUrl).map((provider) => (
          <li key={provider.id} className="flex flex-wrap items-center justify-between gap-2 rounded-[3px] border border-ui-panel-border p-2">
            <span className="flex flex-col">
              <span className="font-medium text-base-fg">{provider.name}</span>
              {provider.description && <span className="text-xs text-base-fg/70">{provider.description}</span>}
            </span>
            <span className="flex flex-wrap gap-2">
              <Button variant="secondary" aria-label={`Sign up at ${provider.name}`} onClick={() => signUp(provider)}>
                Sign up
              </Button>
              {visited?.id === provider.id && (
                <Button className="normal-case tracking-normal" onClick={() => connectTo(provider.issuer)}>
                  Connect to {provider.name}
                </Button>
              )}
            </span>
          </li>
        ))}
      </ul>
      <p role="status" aria-live="polite" className="empty:hidden">
        {visited && !failed && `Sign up in your browser. When you have finished, come back and press Connect to ${visited.name}.`}
      </p>
      {failed && (
        <p role="alert" className="text-sm text-status-error">
          Your browser could not be opened.
        </p>
      )}
    </div>
  );
};
