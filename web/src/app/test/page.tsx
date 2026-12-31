import type { Metadata } from "next";
import { FIRST_DAY, Tester } from "@/components/tester";
import { defaults, describe, recipeOf, type Values } from "@/lib/recipes";

type Search = Record<string, string | string[] | undefined>;

/** Reads a shared link. Values are only shown here; the test route checks them properly. */
function fromLink(q: Search) {
  const recipe = recipeOf(String(q.s ?? ""));
  if (!recipe) return null;
  const values: Values = defaults(recipe);
  for (const [k, b] of Object.entries(recipe.blanks)) {
    const raw = q[k];
    if (typeof raw !== "string") continue;
    if (b.kind === "symbol" || b.kind === "symbols") values[k] = raw.slice(0, 120);
    else if (Number.isInteger(Number(raw))) values[k] = b.kind === "month" ? Math.min(12, Math.max(1, Number(raw))) : Number(raw);
  }
  const from = typeof q.from === "string" && /^20\d\d-\d\d-\d\d$/.test(q.from) ? q.from : FIRST_DAY;
  return { recipe, values, from };
}

export async function generateMetadata({ searchParams }: PageProps<"/test">): Promise<Metadata> {
  const link = fromLink(await searchParams);
  return {
    title: link ? `${link.recipe.name}: does it work?` : "Test a trading strategy",
    description: link ? describe(link.recipe, link.values) : "Fill in the blanks and see whether a strategy beat simply holding, or just got lucky.",
  };
}

export default async function Test({ searchParams }: PageProps<"/test">) {
  const link = fromLink(await searchParams);
  return (
    <div>
      <h1 className="font-sans text-3xl leading-tight text-ink tracking-tight pt-4 mb-5" style={{ fontStretch: "100%" }}>
        Does that strategy actually work?
      </h1>
      <Tester initial={link ? { recipe: link.recipe.id, values: link.values, from: link.from } : undefined} />
    </div>
  );
}
