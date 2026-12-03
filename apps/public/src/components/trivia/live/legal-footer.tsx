// The trivia page's footer (Owner request 2026-12-03): the program's terms and privacy policy, each its newest published version
// (lib/legal.ts latestLegalVersions). Outside <main> and not in the help card: legal links are not help, and the help card is not
// there at all when no CS contact is set. Nothing renders when the program has neither page.
import { LEGAL_KINDS, type LegalKind } from "../../../lib/legal.ts";
import { t } from "../../../lib/t.ts";

export function LegalFooter({ slug, versions }: { readonly slug: string; readonly versions: Partial<Record<LegalKind, number>> }) {
  const links = LEGAL_KINDS.flatMap((kind) => {
    const version = versions[kind];
    return version === undefined ? [] : [{ kind, href: `/legal/${slug}/${kind}/${String(version)}` }];
  });
  if (links.length === 0) return null;
  return (
    <footer className="mx-auto max-w-[720px] px-4 pb-6 md:px-6 md:pb-8 xl:max-w-[1200px]">
      <nav aria-label={t("legal.footerNav")}>
        <ul className="flex flex-wrap items-center justify-center gap-x-6">
          {links.map(({ kind, href }) => (
            <li key={kind}>
              <a href={href} className="inline-flex min-h-11 items-center text-sm text-muted-foreground underline underline-offset-4 hover:text-foreground">
                {kind === "terms" ? t("legal.terms") : t("legal.privacy")}
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </footer>
  );
}
