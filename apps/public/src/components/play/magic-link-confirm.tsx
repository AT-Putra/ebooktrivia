"use client";

// The magic link's confirm page (US-026; plan M8.4, §10 item 4): https://play.<DOMAIN>/masuk#c=<channel>&t=<token>.
// Opening the link (a GET, also by a link scanner or a chat preview) uses nothing up: the token is in the
// fragment, which no server ever receives, and this page reads it, removes it from the address bar and history,
// and asks whether it still works (POST .../magic-link/check, which does not use it up). A link that does not
// (expired, used, replaced, broken) goes straight to the OTP login, which says so. A working one waits for the
// player's click: only that click POSTs the token (single use, 72 h, bound to its channel); the server sets the
// session cookie and the player lands on the trivia home.
import { type MagicLinkTarget, parseMagicLinkFragment } from "@ebooktrivia/core/magic-link-url";
import { Button } from "@ebooktrivia/ui/components/button";
import { CircleNotchIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { t } from "../../lib/t.ts";
import { AFTER_LOGIN_PATH, LINK_EXPIRED_PATH, postJson } from "./api.ts";

type State = { readonly kind: "reading" } | { readonly kind: "ready"; readonly target: MagicLinkTarget };

export function MagicLinkConfirm() {
  const [state, setState] = useState<State>({ kind: "reading" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Read once: React's dev StrictMode runs the effect twice, and the first run has already removed the fragment.
  const link = useRef<MagicLinkTarget | null | undefined>(undefined);

  useEffect(() => {
    if (link.current === undefined) {
      link.current = parseMagicLinkFragment(window.location.hash);
      // The token leaves the address bar and the history entry at once (screenshots, shared screens, back).
      if (window.location.hash !== "") window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    }
    const target = link.current;
    if (target === null) {
      window.location.replace(LINK_EXPIRED_PATH);
      return undefined;
    }
    let live = true;
    void postJson("/api/v1/play/auth/magic-link/check", { channel: target.channel, token: target.token }).then((answer) => {
      if (!live) return;
      // Only a definite "no" leaves; a busy or unreachable server keeps the button (the click gets its own answer).
      if (answer.status === 200 && answer.body["valid"] === false) window.location.replace(LINK_EXPIRED_PATH);
      else setState({ kind: "ready", target });
    });
    return () => {
      live = false;
    };
  }, []);

  async function confirm(target: MagicLinkTarget): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    const answer = await postJson("/api/v1/play/auth/magic-link", { channel: target.channel, token: target.token });
    if (answer.status === 200 || answer.status === 400) {
      // replace: Back does not return to a link that is now used up.
      window.location.replace(answer.status === 200 ? AFTER_LOGIN_PATH : LINK_EXPIRED_PATH);
      return;
    }
    setBusy(false);
    setError(
      answer.status === 0
        ? t("login.errors.network")
        : answer.status === 429
          ? t("login.errors.rateLimited", { seconds: Math.max(answer.retryAfterSeconds, 1) })
          : t("login.errors.unavailable"),
    );
  }

  if (state.kind === "reading") {
    return (
      <section aria-busy="true" className="flex w-full max-w-[420px] flex-col items-center gap-4 rounded-2xl bg-card p-4 text-center text-card-foreground shadow-lg md:p-8">
        <CircleNotchIcon aria-hidden="true" size={28} weight="bold" className="text-primary motion-safe:animate-spin" />
        <h1 className="font-heading text-2xl leading-tight">{t("magicLink.checking")}</h1>
        <noscript>
          <p className="text-base">{t("magicLink.noScript")}</p>
        </noscript>
      </section>
    );
  }

  const { target } = state;
  return (
    <section aria-labelledby="magic-title" className="flex w-full max-w-[420px] flex-col gap-4 rounded-2xl bg-card p-4 text-card-foreground shadow-lg md:p-8">
      <h1 id="magic-title" className="font-heading text-2xl leading-tight">
        {t("magicLink.title")}
      </h1>
      <p className="text-base">{t("magicLink.body")}</p>
      <Button type="button" variant="cta" size="lg" disabled={busy} aria-disabled={busy} aria-describedby={error === null ? undefined : "magic-error"} onClick={() => void confirm(target)}>
        {busy ? <CircleNotchIcon aria-hidden="true" size={18} weight="bold" className="motion-safe:animate-spin" /> : null}
        {busy ? t("magicLink.confirming") : t("magicLink.confirm")}
      </Button>
      {error === null ? null : (
        <p id="magic-error" role="alert" className="text-sm font-medium text-destructive">
          {error}
        </p>
      )}
      <a href="/login" className="text-sm text-primary underline underline-offset-4">
        {t("magicLink.toLogin")}
      </a>
    </section>
  );
}
