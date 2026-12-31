"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";

const ITEMS = [
  { key: "1", href: "/", label: "home", match: (p: string) => p === "/" },
  { key: "2", href: "/test", label: "test", match: (p: string) => p.startsWith("/test") },
  { key: "3", href: "/claims", label: "claims", match: (p: string) => p.startsWith("/claims") },
  { key: "4", href: "/strategies", label: "strategies", match: (p: string) => p.startsWith("/strategies") },
  { key: "5", href: "/portfolios", label: "portfolios", match: (p: string) => p.startsWith("/portfolios") },
  { key: "6", href: "/chats", label: "chats", match: (p: string) => p.startsWith("/chat") },
];

/** The function-key strip. Number keys jump between sections when you're not typing. */
export function Nav({ owner }: { owner: boolean }) {
  const pathname = usePathname();
  const router = useRouter();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      const item = ITEMS.find((i) => i.key === e.key);
      if (item) router.push(item.href);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router]);

  return (
    <header className="border-b border-line bg-canvas sticky top-0 z-20">
      <div className="max-w-[1180px] mx-auto px-4 sm:px-6 h-11 flex items-center gap-4 sm:gap-6">
        <Link href="/" className="text-amber font-semibold tracking-tight" style={{ fontStretch: "112.5%" }}>
          kestrel
        </Link>
        <nav className="flex items-center gap-3 sm:gap-4 overflow-x-auto [scrollbar-width:none]" aria-label="Sections">
          {ITEMS.map((item) => {
            const active = item.match(pathname);
            return (
              <Link
                key={item.href}
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={`flex items-center gap-1.5 whitespace-nowrap ${active ? "text-amber sm:text-ink" : "text-dim hover:text-ink"}`}
              >
                <span className={`kbd hidden sm:inline-block ${active ? "!text-amber !border-amber" : ""}`}>{item.key}</span>
                {item.label}
              </Link>
            );
          })}
        </nav>
        <Link
          href="/owner"
          className="ml-auto text-2xs text-faint hover:text-ink whitespace-nowrap"
          aria-current={pathname === "/owner" ? "page" : undefined}
        >
          {owner ? (
            <>
              <span className="hidden sm:inline">signed in as owner</span>
              <span className="sm:hidden">owner</span>
            </>
          ) : (
            <>
              sign in
            </>
          )}
        </Link>
      </div>
    </header>
  );
}
