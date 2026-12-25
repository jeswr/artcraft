import { Button } from "@storyteller/ui-button";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";

/**
 * A button that asks before it acts, in place. Focus goes to the question when it opens, never to
 * the button that acts, and back to the first button when it closes.
 */
export const ConfirmAction = ({
  label,
  confirm,
  cancel = "Cancel",
  title,
  primary = false,
  danger = false,
  startOpen = false,
  onOpen,
  run,
  children,
}: {
  label: string;
  confirm: string;
  cancel?: string;
  /** The accessible name of the question. */
  title: string;
  primary?: boolean;
  danger?: boolean;
  /** The first button was already pressed, elsewhere: begin at the question. */
  startOpen?: boolean;
  onOpen?: () => void;
  run: () => Promise<unknown>;
  children: ReactNode;
}) => {
  const [open, setOpen] = useState(startOpen);
  const [busy, setBusy] = useState(false);
  const question = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const detail = useId();

  useEffect(() => {
    if (startOpen) onOpen?.();
    // Once: what it starts with, not what it becomes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (open) question.current?.focus();
    else if (opened.current) trigger.current?.querySelector("button")?.focus();
    opened.current = open;
  }, [open]);

  if (!open) {
    return (
      <div ref={trigger}>
        <Button
          variant={primary ? "primary" : "secondary"}
          onClick={() => {
            setOpen(true);
            onOpen?.();
          }}
        >
          {label}
        </Button>
      </div>
    );
  }
  const act = async () => {
    setBusy(true);
    try {
      await run();
    } finally {
      setBusy(false);
      setOpen(false);
    }
  };
  return (
    <div
      ref={question}
      tabIndex={-1}
      role="alertdialog"
      aria-modal="false"
      aria-label={title}
      aria-describedby={detail}
      className="flex w-full flex-col gap-2 rounded-[3px] border border-ui-panel-border p-3 outline-none"
    >
      <p id={detail} className="text-xs text-base-fg/70">{children}</p>
      <div className="flex gap-2">
        <Button variant={danger ? "destructive" : "primary"} disabled={busy} onClick={() => void act()}>
          {confirm}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={() => setOpen(false)}>
          {cancel}
        </Button>
      </div>
    </div>
  );
};
