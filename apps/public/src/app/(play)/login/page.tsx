// play.<DOMAIN>/login (US-026): the WhatsApp OTP login. The paid order page links here (US-022 PLAY_LOGIN_PATH);
// a magic link that no longer works sends the player here with ?link=expired (components/play/api.ts LINK_EXPIRED_PATH).
import type { Metadata } from "next";
import { HelpBlock } from "../../../components/help/help-block.tsx";
import { LoginForm } from "../../../components/play/login-form.tsx";
import { t } from "../../../lib/t.ts";

export const metadata: Metadata = {
  title: `${t("login.pageTitle")} | ${t("common.appName")}`,
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};
export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { readonly searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { link } = await searchParams;
  return (
    <main id="main" className="flex min-h-dvh flex-col items-center justify-center gap-4 px-4 py-6 md:py-10">
      <LoginForm linkExpired={link === "expired"} />
      <HelpBlock className="max-w-[420px]" />
    </main>
  );
}
